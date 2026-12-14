import { REDSHIFT_KIND } from '$lib/constants';
import {
	HISTORY_LIMITS,
	getRedshiftSecretsFilter,
	isRedshiftSecretsEvent,
	isValidOuterGiftWrapShape,
	unwrapGiftWrap,
	unwrapGiftWrapWithSigner,
} from '$lib/crypto';
import {
	clearDecryptionCache,
	evictDecryptionCacheIds,
	isVerifiedOwnerGiftWrap,
	recordVerifiedOwnerGiftWrap,
} from '$lib/models/gift-wrap-secrets';
import {
	QuorumError,
	type QuorumReport,
	RateLimiter,
	executeWithQuorum,
	getUnavailableTargets,
	hasQuorum,
	isPermanentError,
	parseNip20Reason,
	withPublishBackoff,
} from '$lib/rate-limiter';
import {
	DEFAULT_RELAYS as CRYPTO_DEFAULT_RELAYS,
	PerRelayObservationBudget,
	RelayObservationLimitError,
} from '@redshift/crypto';
import { EventStore } from 'applesauce-core';
import { RelayPool, onlyEvents } from 'applesauce-relay';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import { firstValueFrom, take, timeout } from 'rxjs';
import { Subscription } from 'rxjs';
import {
	clearPublicationRecovery,
	finalizePublicationRecovery,
	getPublicationRecoveryRecord,
	isExactPublicationEvent,
	mergePublicationRecovery,
	normalizePublicationRelayUrls,
	preparePublicationRecovery,
	setPublicationRecoveryError,
	setPublicationRetrying,
} from './publication-recovery.svelte';
import type { PublicationContext } from './publication-recovery.svelte';

// Re-export constants for backward compatibility with existing imports
export { REDSHIFT_KIND, getProjectDTag } from '$lib/constants';

/**
 * Rate limiter instance for relay operations
 * - Max 10 requests per second
 * - Minimum 100ms between requests
 */
const rateLimiter = new RateLimiter(10, 1000, 100);
const HISTORY_TEXT_ENCODER = new TextEncoder();

/**
 * Shared Nostr infrastructure for the entire app
 * Following the Applesauce paradigm: EventStore as single source of truth
 */

// Default relays for Redshift (from shared @redshift/crypto package)
export const DEFAULT_RELAYS: string[] = [...CRYPTO_DEFAULT_RELAYS];

// Managed relay for Cloud tier subscribers
export const MANAGED_RELAY = 'wss://relay.redshiftapp.com';
export const MANAGED_RELAY_API = 'https://relay.redshiftapp.com';
const MANAGED_RELAY_ORIGIN = new URL(MANAGED_RELAY).origin;

export function isManagedRelayUrl(relayUrl: string): boolean {
	try {
		return new URL(relayUrl).origin === MANAGED_RELAY_ORIGIN;
	} catch {
		return relayUrl === MANAGED_RELAY;
	}
}

function isValidManagedAuthTemplate(event: EventTemplate): boolean {
	if (event.kind !== 22242 || event.content !== '') return false;
	if (!Array.isArray(event.tags)) return false;
	let hasChallenge = false;
	for (const tag of event.tags) {
		if (!Array.isArray(tag) || tag.length < 2) continue;
		if (tag[0] === 'challenge' && typeof tag[1] === 'string' && tag[1].length > 0) {
			hasChallenge = true;
		}
		if (tag[0] === 'relay') {
			if (typeof tag[1] !== 'string' || !isManagedRelayUrl(tag[1])) {
				return false;
			}
		}
	}
	return hasChallenge;
}

interface RuntimeRelayConfig {
	relays?: unknown;
}

declare global {
	interface Window {
		__REDSHIFT_RUNTIME_CONFIG__?: RuntimeRelayConfig;
	}
}

export function getRuntimeRelays(
	config: RuntimeRelayConfig | undefined = typeof window !== 'undefined'
		? window.__REDSHIFT_RUNTIME_CONFIG__
		: undefined,
) {
	if (!Array.isArray(config?.relays)) return [...DEFAULT_RELAYS];
	const relays: string[] = [];
	for (const value of config.relays) {
		if (typeof value !== 'string') return [...DEFAULT_RELAYS];
		try {
			const url = new URL(value);
			const localPlaintext =
				url.protocol === 'ws:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
			if (url.protocol !== 'wss:' && !localPlaintext) return [...DEFAULT_RELAYS];
			relays.push(url.href);
		} catch {
			return [...DEFAULT_RELAYS];
		}
	}
	return relays.length > 0 ? [...new Set(relays)] : [...DEFAULT_RELAYS];
}

// Cache for payment status to avoid repeated API calls
let paymentStatusCache: { pubkey: string; paid: boolean; checkedAt: number } | null = null;
const PAYMENT_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Track if we've synced secrets to managed relay this session
let hasSyncedToManagedRelay = false;

/**
 * Check if a pubkey has paid for managed relay access
 */
export async function checkManagedRelayAccess(pubkey: string): Promise<boolean> {
	// Check cache first
	if (
		paymentStatusCache &&
		paymentStatusCache.pubkey === pubkey &&
		Date.now() - paymentStatusCache.checkedAt < PAYMENT_CACHE_TTL
	) {
		return paymentStatusCache.paid;
	}

	try {
		const response = await fetch(
			`${MANAGED_RELAY_API}/api/check-payment?pubkey=${encodeURIComponent(pubkey)}`,
		);
		if (!response.ok) return false;

		const data = await response.json();
		const paid = data.paid === true;

		// Cache the result
		paymentStatusCache = { pubkey, paid, checkedAt: Date.now() };

		return paid;
	} catch (error) {
		console.error('Error checking managed relay access:', error);
		return false;
	}
}

/**
 * Get relays for a user, including managed relay if they have access
 */
export async function getRelaysForUser(pubkey: string): Promise<string[]> {
	const hasAccess = await checkManagedRelayAccess(pubkey);
	const baseRelays = getRuntimeRelays();

	if (hasAccess) {
		return [MANAGED_RELAY, ...baseRelays.filter((relay) => relay !== MANAGED_RELAY)];
	}

	return baseRelays;
}

const HEX_PUBKEY_PATTERN = /^[0-9a-f]{64}$/;

class SessionEndedError extends Error {
	constructor(message = 'Relay session ended') {
		super(message);
		this.name = 'SessionEndedError';
	}
}

function matchesSubscribedFilter(
	event: NostrEvent,
	pubkey: string,
	allowedKinds: readonly number[],
): boolean {
	// Never accept unsolicited kind-5 deletion events from untrusted relays.
	if (event.kind === 5 || !allowedKinds.includes(event.kind)) {
		return false;
	}
	if (event.kind === 1059) {
		return (
			isRedshiftSecretsEvent(event) &&
			Array.isArray(event.tags) &&
			event.tags.some((tag) => Array.isArray(tag) && tag[0] === 'p' && tag[1] === pubkey)
		);
	}
	if (event.kind === REDSHIFT_KIND || event.kind === 0) {
		return event.pubkey === pubkey;
	}
	return false;
}

/**
 * Verify that a kind-1059 event is an authentic owner-authored Redshift Gift Wrap
 * before allowing it to be re-published onto the authenticated managed relay.
 */
async function isAuthenticOwnerGiftWrap(event: NostrEvent, ownerPubkey: string): Promise<boolean> {
	if (!isValidOuterGiftWrapShape(event, ownerPubkey)) return false;
	if (!verifyEvent(event)) return false;
	if (isVerifiedOwnerGiftWrap(ownerPubkey, event.id)) return true;

	const { getDecryptFn, getPrivateKey } = await import('./auth.svelte');
	const privateKey = await getPrivateKey();
	if (privateKey) {
		try {
			const unwrapped = unwrapGiftWrap(event, privateKey);
			recordVerifiedOwnerGiftWrap(ownerPubkey, event.id, unwrapped);
			return true;
		} catch {
			return false;
		} finally {
			privateKey.fill(0);
		}
	}

	const decryptFn = getDecryptFn();
	if (!decryptFn) return false;
	try {
		const unwrapped = await unwrapGiftWrapWithSigner(event, ownerPubkey, decryptFn);
		recordVerifiedOwnerGiftWrap(ownerPubkey, event.id, unwrapped);
		return true;
	} catch {
		return false;
	}
}

/**
 * Sync all existing authentic owner-authored secrets to the managed relay.
 * Called when user has paid for managed relay access.
 */
export async function syncSecretsToManagedRelay(
	ownerPubkey?: string,
): Promise<{ synced: number; errors: number }> {
	if (hasSyncedToManagedRelay || relayIngestionHalted) {
		console.debug('Skipping managed relay sync (already synced or ingestion halted)');
		return { synced: 0, errors: 0 };
	}

	const generation = connectionGeneration;
	let owner = ownerPubkey;
	if (!owner) {
		const { getAuthState } = await import('./auth.svelte');
		owner = getAuthState().pubkey ?? undefined;
	}
	if (!owner || !HEX_PUBKEY_PATTERN.test(owner)) {
		return { synced: 0, errors: 0 };
	}

	let synced = 0;
	let errors = 0;

	// Only sync authenticated NIP-59 gift-wrapped secrets (kind 1059) to the managed relay.
	// Plaintext kind 30078 project metadata and unverified public-relay spam are excluded.
	const secretEvents = eventStore.database.getByFilters([{ kinds: [1059] }]);

	console.debug(`Syncing up to ${secretEvents.length} events to managed relay...`);

	// Publish each cryptographically verified owner-authored event to the managed relay
	for (const event of secretEvents) {
		if (generation !== connectionGeneration || relayIngestionHalted) {
			return { synced, errors };
		}
		if (!(await isAuthenticOwnerGiftWrap(event, owner))) {
			continue;
		}
		if (generation !== connectionGeneration || relayIngestionHalted) {
			return { synced, errors };
		}
		try {
			await rateLimiter.waitForSlot();
			if (generation !== connectionGeneration || relayIngestionHalted) {
				return { synced, errors };
			}
			await relayPool.publish([MANAGED_RELAY], event);
			synced++;
		} catch (error) {
			console.error(`Failed to sync event ${event.id} to managed relay:`, error);
			errors++;
		}
	}

	if (generation === connectionGeneration && !relayIngestionHalted) {
		hasSyncedToManagedRelay = true;
	}
	console.debug(`Synced ${synced} events to managed relay (${errors} errors)`);

	return { synced, errors };
}

/**
 * Reset the sync flag (e.g., when user disconnects)
 */
export function resetManagedRelaySync(): void {
	hasSyncedToManagedRelay = false;
}

/**
 * Clear the payment status cache (for testing)
 */
export function clearPaymentCache(): void {
	paymentStatusCache = null;
}

class RedshiftEventStore extends EventStore {
	clearDeletionState(): void {
		this.deletedIds?.clear();
		this.deletedCoords?.clear();
		this.expirations?.clear();
		if (this.expirationTimeout !== null && this.expirationTimeout !== undefined) {
			clearTimeout(this.expirationTimeout);
			this.expirationTimeout = null;
		}
		this.nextExpirationCheck = null;
	}
}

// Single EventStore instance for the entire app. Disconnect clears it in place so
// shared model subscriptions remain bound to the same lifecycle-owned store.
// Explicitly verify cryptographic event IDs and Schnorr signatures on every insertion.
export const eventStore = new RedshiftEventStore();
eventStore.verifyEvent = verifyEvent;

// Single RelayPool instance for the entire app
export const relayPool = new RelayPool();

// Track active subscriptions
let activeSubscription: { unsubscribe: () => void } | null = null;
let managedRelayAuthSubscription: Subscription | null = null;
let connectionFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let connectionGeneration = 0;
let ingestionBudget = new PerRelayObservationBudget();
let relayIngestionHalted = false;
let relayIngestionHaltReason: string | null = null;

const DEFAULT_INGESTION_HALT_REASON =
	'Relay observation exceeded the fixed safety bound; reconnect before reading or writing secrets.';

export function isRelayIngestionHalted(): boolean {
	return relayIngestionHalted;
}

export function getRelayIngestionHaltReason(): string | null {
	return relayIngestionHaltReason;
}

function clearEventStoreAndDeletions(): void {
	eventStore.removeByFilters({});
	eventStore.clearDeletionState();
}

function evictEventsFromStore(ids: readonly string[]): void {
	if (ids.length === 0) return;
	for (const id of ids) {
		if (typeof eventStore.remove === 'function') {
			eventStore.remove(id);
		}
	}
	evictDecryptionCacheIds(ids);
}

function stopRelayIngestion(reason = DEFAULT_INGESTION_HALT_REASON) {
	relayIngestionHalted = true;
	relayIngestionHaltReason = reason;
	connectionGeneration += 1;
	activeSubscription?.unsubscribe();
	activeSubscription = null;
	managedRelayAuthSubscription?.unsubscribe();
	managedRelayAuthSubscription = null;
	if (connectionFallbackTimer) clearTimeout(connectionFallbackTimer);
	connectionFallbackTimer = null;
	clearDecryptionCache();
	clearEventStoreAndDeletions();
	relayState = { ...relayState, status: 'error' };
}

interface ManagedAuthRelay {
	readonly authenticated: boolean;
	challenge$: {
		subscribe(observer: (challenge: string | null) => void): Subscription;
	};
	authenticate(signer: {
		signEvent(event: EventTemplate): NostrEvent | Promise<NostrEvent>;
	}): Promise<{ ok: boolean; message?: string }>;
}

export function watchManagedRelayAuthentication(
	relay: ManagedAuthRelay,
	signAuthEvent: (event: EventTemplate) => Promise<NostrEvent>,
	onError: (error: Error) => void,
): Subscription {
	let inFlight = false;
	let disposed = false;
	const inner = relay.challenge$.subscribe((challenge) => {
		if (disposed || !challenge || relay.authenticated || inFlight) return;
		inFlight = true;
		void relay
			.authenticate({
				signEvent: async (template) => {
					if (disposed) {
						throw new SessionEndedError('Managed relay authentication cancelled');
					}
					if (!isValidManagedAuthTemplate(template)) {
						throw new Error('Refused to sign invalid NIP-42 AUTH template for managed relay');
					}
					const signed = await signAuthEvent(template);
					if (disposed) {
						throw new SessionEndedError('Managed relay authentication cancelled');
					}
					return signed;
				},
			})
			.then((response) => {
				if (disposed) return;
				if (!response.ok) throw new Error(response.message || 'Relay authentication rejected');
			})
			.catch((error: unknown) => {
				if (disposed || error instanceof SessionEndedError) return;
				onError(error instanceof Error ? error : new Error(String(error)));
			})
			.finally(() => {
				inFlight = false;
			});
	});
	const wrapper = new Subscription(() => {
		disposed = true;
		inner.unsubscribe();
	});
	return wrapper;
}

// Relay connection status
export type RelayStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface RelayState {
	status: RelayStatus;
	connectedCount: number;
	totalCount: number;
	relays: string[];
	hasManagedAccess: boolean;
}

let relayState = $state<RelayState>({
	status: 'disconnected',
	connectedCount: 0,
	totalCount: 0,
	relays: [],
	hasManagedAccess: false,
});

/**
 * Get current relay connection state (reactive)
 */
export function getRelayState(): RelayState {
	return relayState;
}

/**
 * Connect to relays and start syncing events for a user
 */
export function connectAndSync(pubkey: string, relays: string[] = DEFAULT_RELAYS): void {
	const generation = ++connectionGeneration;
	relayIngestionHalted = false;
	relayIngestionHaltReason = null;
	// Clean up resources owned by any previous connection lifecycle.
	if (activeSubscription) {
		activeSubscription.unsubscribe();
	}
	if (connectionFallbackTimer) {
		clearTimeout(connectionFallbackTimer);
		connectionFallbackTimer = null;
	}

	managedRelayAuthSubscription?.unsubscribe();
	managedRelayAuthSubscription = null;

	// Update relay state
	const hasManagedAccess = relays.some((relay) => isManagedRelayUrl(relay));
	ingestionBudget = new PerRelayObservationBudget(relays, {
		verifyEvent: (event) =>
			matchesSubscribedFilter(event, pubkey, [1059, REDSHIFT_KIND, 0]) && verifyEvent(event),
	});
	relayState = {
		status: 'connecting',
		connectedCount: 0,
		totalCount: relays.length,
		relays,
		hasManagedAccess,
	};

	// Subscribe to:
	// 1. NIP-59 Gift Wrap events (kind 1059) with redshift-secrets type tag for encrypted secrets
	// 2. Redshift events (Kind 30078) for project metadata (public relays only)
	// 3. Profile events (Kind 0) for displaying user info (public relays only)
	if (hasManagedAccess) {
		const managedRelayUrl = relays.find((relay) => isManagedRelayUrl(relay)) ?? MANAGED_RELAY;
		managedRelayAuthSubscription = watchManagedRelayAuthentication(
			relayPool.relay(managedRelayUrl),
			async (template) => {
				if (generation !== connectionGeneration || relayIngestionHalted) {
					throw new SessionEndedError('Managed relay authentication cancelled');
				}
				const { signEvent } = await import('./auth.svelte');
				return signEvent(template);
			},
			(error) => {
				if (generation !== connectionGeneration || relayIngestionHalted) return;
				console.error('Managed relay authentication failed:', error);
				relayState = { ...relayState, status: 'error' };
			},
		);
	}

	const secretsFilter = {
		...getRedshiftSecretsFilter(pubkey),
		limit: HISTORY_LIMITS.maxObservedEvents,
	};

	// Every connection performs the same bounded full query. Raw outer-event timestamps
	// are untrusted and must never narrow a later state subscription.
	const redshiftFilter = { kinds: [REDSHIFT_KIND], authors: [pubkey] };
	const profileFilter = { kinds: [0], authors: [pubkey] };

	const childSubs = new Map<string, { unsubscribe: () => void }>();
	for (const relay of relays) {
		const managed = isManagedRelayUrl(relay);
		const allowedKinds = managed ? [1059] : [1059, REDSHIFT_KIND, 0];
		// Managed relay policy strictly accepts only kind-1059 secret filters.
		const filters = managed ? [secretsFilter] : [secretsFilter, redshiftFilter, profileFilter];
		const sub = relayPool
			.subscription([relay], filters)
			.pipe(onlyEvents())
			.subscribe({
				next: (event: NostrEvent) => {
					if (generation !== connectionGeneration || relayIngestionHalted) return;
					if (ingestionBudget.isQuarantined(relay)) return;
					// Reject unsolicited kinds (including kind-5 deletions) before EventStore or dedup.
					if (!matchesSubscribedFilter(event, pubkey, allowedKinds)) return;
					let result: { accepted: boolean; quarantined: boolean; evictedIds: string[] };
					try {
						result = ingestionBudget.acceptFromRelay(relay, event);
					} catch (error) {
						// Every configured relay exceeded the observation bound: fail closed.
						stopRelayIngestion();
						console.error('Relay ingestion stopped:', error);
						return;
					}
					if (result.evictedIds.length > 0) {
						evictEventsFromStore(result.evictedIds);
					}
					if (result.quarantined || ingestionBudget.isQuarantined(relay)) {
						childSubs.get(relay)?.unsubscribe();
						childSubs.delete(relay);
						if (ingestionBudget.allQuarantined()) {
							stopRelayIngestion();
							console.error('Relay ingestion stopped: all relays exceeded observation budget');
						} else {
							console.warn(`Quarantined flooded relay ${relay}; continuing with remaining relays`);
						}
						return;
					}
					if (!result.accepted) return;
					if (!verifyEvent(event)) return;
					eventStore.add(event);

					// Mark as connected once we receive any event
					if (relayState.status !== 'connected') {
						relayState = {
							...relayState,
							status: 'connected',
							connectedCount: 1, // At least one relay delivered an event
						};
					}
				},
				error: (err) => {
					if (generation !== connectionGeneration || relayIngestionHalted) return;
					console.error(`Relay subscription error (${relay}):`, err);
					childSubs.delete(relay);
					if (childSubs.size === 0) {
						relayState = {
							...relayState,
							status: 'error',
						};
					}
				},
			});
		childSubs.set(relay, sub);
	}
	activeSubscription = {
		unsubscribe: () => {
			for (const sub of childSubs.values()) sub.unsubscribe();
			childSubs.clear();
		},
	};
	if (generation !== connectionGeneration || relayIngestionHalted) {
		activeSubscription.unsubscribe();
	}

	// Fallback timeout: if no events are received within 10 seconds,
	// mark as connected with no data rather than error.
	// New users with zero events will hit this, and it's not an error.
	// Normal connections will be marked 'connected' when the first event arrives
	// (see the next() handler above).
	connectionFallbackTimer = setTimeout(() => {
		connectionFallbackTimer = null;
		if (generation !== connectionGeneration || relayIngestionHalted) return;
		if (relayState.status === 'connecting') {
			relayState = {
				...relayState,
				// Mark as connected but with no data, not as error
				// New users with zero events will hit this, and it's not an error
				status: 'connected',
				connectedCount: 0,
			};
		}
	}, 10000);
}

/**
 * Disconnect from relays and clean up
 */
export function disconnect(): void {
	connectionGeneration += 1;
	relayIngestionHalted = false;
	relayIngestionHaltReason = null;
	ingestionBudget = new PerRelayObservationBudget();
	if (activeSubscription) {
		activeSubscription.unsubscribe();
		activeSubscription = null;
	}
	if (connectionFallbackTimer) {
		clearTimeout(connectionFallbackTimer);
		connectionFallbackTimer = null;
	}
	managedRelayAuthSubscription?.unsubscribe();
	managedRelayAuthSubscription = null;
	// Actively close and remove every relay WebSocket from the pool so NIP-42
	// authentication state and sockets never persist across browser sessions.
	if (relayPool.relays) {
		for (const relay of [...relayPool.relays.values()]) {
			try {
				if (typeof relayPool.remove === 'function') {
					relayPool.remove(relay, true);
				} else if (typeof relay.close === 'function') {
					relay.close();
				}
			} catch {
				// Ignore teardown errors when closing relay sockets
			}
		}
	}
	relayState = {
		status: 'disconnected',
		connectedCount: 0,
		totalCount: 0,
		relays: [],
		hasManagedAccess: false,
	};
	// Clear every cached event and deletion tracking state in place. This prevents
	// cross-user leakage while keeping shared model subscriptions bound.
	clearEventStoreAndDeletions();
	// Clear the decryption cache so decrypted secrets from the previous user are purged
	clearDecryptionCache();
	// Reset sync flag so next session will sync again
	resetManagedRelaySync();
	// Recovery state is scoped to the authenticated browser session.
	clearPublicationRecovery();
}

export async function withPublishTimeout<T>(
	operation: Promise<T>,
	relay: string,
	timeoutMs = 5000,
) {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeoutPromise = new Promise<never>((_, reject) => {
			timeout = setTimeout(() => reject(new Error(`Publish timeout for ${relay}`)), timeoutMs);
		});
		return await Promise.race([operation, timeoutPromise]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

/**
 * Refresh secret history events across relays with per-relay budget isolation.
 * A single flooded relay is quarantined and its exclusive events evicted without
 * terminating healthy relays or the live session.
 */
export async function refreshRedshiftEvents(pubkey: string) {
	if (!HEX_PUBKEY_PATTERN.test(pubkey)) throw new Error('Invalid Redshift history owner');
	if (relayIngestionHalted) {
		throw new Error(relayIngestionHaltReason ?? DEFAULT_INGESTION_HALT_REASON);
	}
	const generation = connectionGeneration;
	const assertSession = () => {
		if (generation !== connectionGeneration || relayIngestionHalted) {
			throw new SessionEndedError('Relay session ended');
		}
	};
	const targets = normalizePublicationRelayUrls(
		relayState.relays.length > 0 ? relayState.relays : DEFAULT_RELAYS,
	);
	await rateLimiter.waitForSlot();
	assertSession();

	const queryBudget = new PerRelayObservationBudget(targets, {
		verifyEvent: (event) => matchesSubscribedFilter(event, pubkey, [1059]) && verifyEvent(event),
	});
	const collected = new Map<string, NostrEvent>();
	const filter = {
		...getRedshiftSecretsFilter(pubkey),
		limit: HISTORY_LIMITS.maxObservedEvents + 1,
	};

	await new Promise<void>((resolve, reject) => {
		const subs = new Map<string, { unsubscribe: () => void }>();
		let settled = false;
		let remaining = targets.length;
		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

		const cleanup = () => {
			if (deadlineTimer !== null) {
				clearTimeout(deadlineTimer);
				deadlineTimer = null;
			}
			for (const sub of subs.values()) {
				sub.unsubscribe();
			}
			subs.clear();
		};

		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		const finishRelay = (relay: string) => {
			if (settled) return;
			const sub = subs.get(relay);
			if (sub) {
				subs.delete(relay);
				sub.unsubscribe();
			}
			remaining -= 1;
			if (remaining <= 0) {
				settled = true;
				cleanup();
				resolve();
			}
		};

		deadlineTimer = setTimeout(() => {
			fail(new Error('Relay history refresh timed out before completion'));
		}, 10_000);

		for (const relay of targets) {
			let relayDone = false;
			const markDone = () => {
				if (relayDone) return;
				relayDone = true;
				finishRelay(relay);
			};

			const sub = relayPool.request([relay], [filter]).subscribe({
				next: (event: NostrEvent) => {
					if (settled || relayDone) return;
					if (generation !== connectionGeneration || relayIngestionHalted) {
						fail(new SessionEndedError('Relay session ended'));
						return;
					}
					if (queryBudget.isQuarantined(relay)) {
						markDone();
						return;
					}
					if (!matchesSubscribedFilter(event, pubkey, [1059])) {
						return;
					}
					let result: { accepted: boolean; quarantined: boolean; evictedIds: string[] };
					try {
						result = queryBudget.acceptFromRelay(relay, event);
					} catch (error) {
						if (error instanceof RelayObservationLimitError) {
							stopRelayIngestion();
						}
						fail(error);
						return;
					}
					for (const evictedId of result.evictedIds) {
						collected.delete(evictedId);
					}
					if (result.quarantined || queryBudget.isQuarantined(relay)) {
						if (queryBudget.allQuarantined()) {
							stopRelayIngestion();
							fail(new RelayObservationLimitError());
							return;
						}
						markDone();
						return;
					}
					if (!result.accepted) return;
					if (!verifyEvent(event)) return;
					collected.set(event.id, event);
				},
				error: () => {
					if (settled || relayDone) return;
					if (generation !== connectionGeneration || relayIngestionHalted) {
						fail(new SessionEndedError('Relay session ended'));
						return;
					}
					markDone();
				},
				complete: () => {
					if (settled || relayDone) return;
					if (generation !== connectionGeneration || relayIngestionHalted) {
						fail(new SessionEndedError('Relay session ended'));
						return;
					}
					markDone();
				},
			});

			if (!relayDone && !settled) {
				subs.set(relay, sub);
			} else {
				sub.unsubscribe();
			}
		}
	});

	assertSession();
	if (queryBudget.allQuarantined()) {
		stopRelayIngestion();
		throw new RelayObservationLimitError();
	}

	const ordered = [...collected.values()].sort((left, right) => {
		if (left.created_at !== right.created_at) return right.created_at - left.created_at;
		return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
	});

	let totalCiphertextBytes = 0;
	for (const event of ordered) {
		totalCiphertextBytes += HISTORY_TEXT_ENCODER.encode(event.content).length;
	}
	const truncated =
		ordered.length >= HISTORY_LIMITS.maxObservedEvents ||
		totalCiphertextBytes > HISTORY_LIMITS.maxCiphertextBytes;

	for (const event of ordered) {
		eventStore.add(event);
	}

	return {
		observedEvents: ordered.length,
		truncated,
	};
}

export async function publishEvent(
	event: NostrEvent,
	relays?: string[],
	context?: PublicationContext,
): Promise<QuorumReport<string>> {
	if (relayIngestionHalted) {
		throw new Error(relayIngestionHaltReason ?? DEFAULT_INGESTION_HALT_REASON);
	}
	const generation = connectionGeneration;
	const recoverableSecretEvent = event.kind === 1059;
	const rawTargets = relays ?? (relayState.relays.length > 0 ? relayState.relays : DEFAULT_RELAYS);
	// Managed relay strictly accepts only kind-1059 encrypted Gift Wraps.
	// Exclude it from default non-1059 metadata/deletion publications when public relays exist.
	const scopedTargets =
		!relays && !recoverableSecretEvent
			? rawTargets.filter((relay) => !isManagedRelayUrl(relay))
			: rawTargets;
	const targets = normalizePublicationRelayUrls(
		scopedTargets.length > 0 ? scopedTargets : rawTargets,
	);
	if (recoverableSecretEvent) {
		const ownerPubkey = context?.ownerPubkey ?? eventOwner(event);
		preparePublicationRecovery(event, targets, { ...context, ownerPubkey });
	}
	let report: QuorumReport<string>;
	try {
		report = await executeWithQuorum(targets, event.id, (relay) =>
			publishEventToRelay(relay, event, generation),
		);
	} catch (error) {
		if (generation !== connectionGeneration || relayIngestionHalted) {
			throw new SessionEndedError('Relay session ended during publication');
		}
		if (!(error instanceof QuorumError)) throw error;
		if (recoverableSecretEvent) {
			finalizePublicationRecovery(event.id, error.report as QuorumReport<string>);
		}
		throw error;
	}
	if (generation !== connectionGeneration || relayIngestionHalted) {
		throw new SessionEndedError('Relay session ended during publication');
	}
	if (recoverableSecretEvent) finalizePublicationRecovery(event.id, report);
	// Only expose the event as durable local state after publication quorum succeeds.
	eventStore.add(event);
	return report;
}

export async function retryPublication(eventId: string): Promise<QuorumReport<string>> {
	if (relayIngestionHalted) {
		throw new Error(relayIngestionHaltReason ?? DEFAULT_INGESTION_HALT_REASON);
	}
	const generation = connectionGeneration;
	const record = getPublicationRecoveryRecord(eventId);
	if (!record) throw new Error(`Publication recovery record not found: ${eventId}`);
	const unavailable = getUnavailableTargets(record.report);
	if (unavailable.length === 0) return record.report;
	setPublicationRetrying(eventId, true);
	setPublicationRecoveryError(null);
	try {
		let retryReport: QuorumReport<string>;
		try {
			retryReport = await executeWithQuorum(unavailable, eventId, (relay) =>
				publishEventToRelay(relay, record.event, generation),
			);
		} catch (error) {
			if (generation !== connectionGeneration || relayIngestionHalted) {
				throw new SessionEndedError('Relay session ended during publication retry');
			}
			if (!(error instanceof QuorumError)) throw error;
			retryReport = error.report as QuorumReport<string>;
		}
		if (generation !== connectionGeneration || relayIngestionHalted) {
			throw new SessionEndedError('Relay session ended during publication retry');
		}
		const merged = mergePublicationRecovery(eventId, retryReport);
		if (hasQuorum(merged)) eventStore.add(record.event);
		return merged;
	} catch (error) {
		if (generation === connectionGeneration && !relayIngestionHalted) {
			setPublicationRecoveryError(error instanceof Error ? error.message : String(error));
		}
		throw error;
	} finally {
		if (generation === connectionGeneration) {
			setPublicationRetrying(eventId, false);
		}
	}
}

async function publishEventToRelay(relay: string, event: NostrEvent, generation: number) {
	await withPublishBackoff(
		async () => {
			if (generation !== connectionGeneration || relayIngestionHalted) {
				throw new SessionEndedError('Relay session ended during publication');
			}
			await rateLimiter.waitForSlot();
			if (generation !== connectionGeneration || relayIngestionHalted) {
				throw new SessionEndedError('Relay session ended during publication');
			}
			try {
				const publishPromise = relayPool
					.publish([relay], event, { reconnect: false, timeout: 5000 })
					.then((responses) => {
						const response = responses[0];
						if (!response?.ok)
							throw new Error(response?.message || `Relay rejected event at ${relay}`);
					});
				await withPublishTimeout(publishPromise, relay);
			} catch (error) {
				if (generation !== connectionGeneration || relayIngestionHalted) {
					throw new SessionEndedError('Relay session ended during publication');
				}
				if (parseNip20Reason(error).code !== 'duplicate') throw error;
				try {
					const candidate = await firstValueFrom(
						relayPool
							.request([relay], [{ ids: [event.id] }])
							.pipe(take(1), timeout({ first: 2000 })),
					);
					if (generation !== connectionGeneration || relayIngestionHalted) {
						throw new SessionEndedError('Relay session ended during publication');
					}
					if (isExactPublicationEvent(candidate, event)) return;
				} catch (innerError) {
					if (innerError instanceof SessionEndedError) throw innerError;
					// Unconfirmed duplicate remains unavailable and follows normal retry policy.
				}
				throw error;
			}
		},
		{
			retry: (error) => {
				if (
					error instanceof SessionEndedError ||
					generation !== connectionGeneration ||
					relayIngestionHalted
				) {
					return false;
				}
				return !isPermanentError(error);
			},
		},
	);
}

function eventOwner(event: NostrEvent) {
	if (event.kind !== 1059) return event.pubkey;
	const recipients = event.tags.filter((tag) => tag[0] === 'p');
	const owner = recipients.length === 1 ? recipients[0]?.[1] : undefined;
	if (!owner) throw new Error('Gift Wrap publication requires exactly one owner recipient');
	return owner;
}
