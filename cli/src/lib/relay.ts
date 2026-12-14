/**
 * Nostr Relay Communication Module
 *
 * L4: Integration-Contractor - Nostr protocol communication
 *
 * This module provides rate-limited and resilient relay connections
 * with exponential backoff for transient failures.
 */

import {
	PerRelayObservationBudget,
	RelayObservationBudget,
	RelayObservationLimitError,
} from '@redshift/crypto';
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { SimplePool } from 'nostr-tools/pool';
import { verifyEvent } from 'nostr-tools/pure';
import { normalizeRelayUrls } from './config';
import { HISTORY_LIMITS, compareSecretVersions } from './crypto';
import { RelayError } from './errors';
import {
	QuorumError,
	RateLimiter,
	executeWithQuorum,
	getUnavailableTargets,
	isPermanentError,
	mergeQuorumReports,
	parseNip20Reason,
	sanitizeRelayReason,
	withPublishBackoff,
	withQueryBackoff,
} from './rate-limiter';
import type { QuorumOutcomeState, QuorumReport } from './rate-limiter';
import type { NostrEvent, UnsignedEvent } from './types';
import { NostrKinds, REDSHIFT_TYPE_TAG } from './types';

/**
 * Default rate limiter configuration for relay operations
 * - Max 10 requests per second window
 * - Minimum 100ms between requests
 */
const defaultRateLimiter = new RateLimiter(10, 1000, 100);

export interface RelayPublishOutcome {
	relay: string;
	state: QuorumOutcomeState;
	reason?: string;
}

export interface PublishReport {
	eventId: string;
	required: number;
	accepted: string[];
	failed: Array<{ relay: string; reason: string }>;
	outcomes: RelayPublishOutcome[];
}

export class PublishQuorumError extends RelayError {
	readonly report: PublishReport;
	readonly event: NostrEvent;

	constructor(report: PublishReport, event: NostrEvent) {
		super(
			`Publish quorum failed: ${report.accepted.length}/${report.required} relays accepted event ${report.eventId}`,
			'publish',
		);
		this.name = 'PublishQuorumError';
		this.report = report;
		this.event = event;
	}
}

function fromSharedReport(report: QuorumReport<string>): PublishReport {
	return {
		eventId: report.operationId,
		required: report.required,
		accepted: report.accepted,
		failed: report.failed.map(({ target, reason }) => ({ relay: target, reason })),
		outcomes: report.outcomes.map(({ target, state, reason }) => ({
			relay: target,
			state,
			...(reason === undefined ? {} : { reason }),
		})),
	};
}

function toSharedReport(report: PublishReport): QuorumReport<string> {
	return {
		operationId: report.eventId,
		required: report.required,
		accepted: report.accepted,
		failed: report.failed.map(({ relay, reason }) => ({ target: relay, reason })),
		outcomes: report.outcomes.map(({ relay, state, reason }) => ({
			target: relay,
			state,
			...(reason === undefined ? {} : { reason }),
		})),
	};
}

export function getUnavailableRelays(report: PublishReport): string[] {
	return getUnavailableTargets(toSharedReport(report));
}

export function mergePublishReports(previous: PublishReport, retry: PublishReport): PublishReport {
	return fromSharedReport(mergeQuorumReports(toSharedReport(previous), toSharedReport(retry)));
}

export async function publishWithQuorum(
	relays: string[],
	event: NostrEvent,
	publishOne: (relay: string, event: NostrEvent) => Promise<void>,
	required = Math.floor(relays.length / 2) + 1,
): Promise<PublishReport> {
	try {
		const shared = await executeWithQuorum(
			relays,
			event.id,
			(relay) => publishOne(relay, event),
			required,
		);
		return fromSharedReport(shared);
	} catch (error) {
		if (!(error instanceof QuorumError)) throw error;
		throw new PublishQuorumError(fromSharedReport(error.report as QuorumReport<string>), event);
	}
}

/**
 * Relay pool wrapper for managing connections with rate limiting
 */
export interface RelayPool {
	relays: string[];
	pool: SimplePool;
	/**
	 * Subscribe to events matching filter
	 */
	subscribe(
		filter: Filter,
		onEvent: (event: NostrEvent) => void,
		onEose?: () => void,
	): { close: () => void };
	/**
	 * Publish an event to all relays (with rate limiting and retry)
	 */
	publish(event: NostrEvent): Promise<PublishReport>;
	/** Publish an exact signed event to an explicit configured relay subset. */
	publishTo(relays: string[], event: NostrEvent, required?: number): Promise<PublishReport>;
	/**
	 * Query events and wait for EOSE (with rate limiting and retry)
	 */
	query(filter: Filter, timeout?: number): Promise<NostrEvent[]>;
	/**
	 * Close all relay connections
	 */
	close(): void;
	/**
	 * Reset the rate limiter (useful for testing)
	 */
	resetRateLimiter(): void;
}

/**
 * Options for creating a relay pool
 */
function isByteIdenticalVerifiedEvent(candidate: NostrEvent, expected: NostrEvent) {
	return (
		verifyEvent(candidate) &&
		candidate.id === expected.id &&
		candidate.pubkey === expected.pubkey &&
		candidate.created_at === expected.created_at &&
		candidate.kind === expected.kind &&
		candidate.content === expected.content &&
		candidate.sig === expected.sig &&
		JSON.stringify(candidate.tags) === JSON.stringify(expected.tags)
	);
}

export const MANAGED_RELAY_URL = 'wss://relay.redshiftapp.com/';

function normalizeSingleRelayUrl(url: string): string | null {
	try {
		return normalizeRelayUrls([url], 'auth relay')[0] ?? null;
	} catch {
		return null;
	}
}

const MAX_NIP42_AUTH_SKEW_SECONDS = 600;

export function isValidNip42AuthTemplate(event: EventTemplate, expectedRelayUrl: string): boolean {
	if (event.kind !== 22242 || event.content !== '' || !Array.isArray(event.tags)) return false;
	if (!Number.isInteger(event.created_at)) return false;
	const now = Math.floor(Date.now() / 1000);
	if (Math.abs(event.created_at - now) > MAX_NIP42_AUTH_SKEW_SECONDS) return false;
	const relayTags = event.tags.filter((tag) => tag[0] === 'relay');
	const challengeTags = event.tags.filter((tag) => tag[0] === 'challenge');
	if (relayTags.length !== 1 || challengeTags.length !== 1) return false;
	const relayTag = relayTags[0]?.[1];
	const challengeTag = challengeTags[0]?.[1];
	if (!relayTag || !challengeTag || challengeTag.trim().length === 0) return false;
	const normalizedTagRelay = normalizeSingleRelayUrl(relayTag);
	const normalizedExpected = normalizeSingleRelayUrl(expectedRelayUrl);
	return normalizedTagRelay !== null && normalizedTagRelay === normalizedExpected;
}

export interface RelayPoolOptions {
	/** Sign a NIP-42 AUTH template when an authorized relay challenges this client. */
	authSigner?: (event: EventTemplate) => Promise<VerifiedEvent>;
	/**
	 * Relay URLs permitted to trigger automatic NIP-42 AUTH signing.
	 * Defaults to the managed Redshift relay only so untrusted project relays
	 * cannot induce unsolicited identity proofs.
	 */
	authRelays?: string[];
	/** Deterministic transport seams for tests. */
	publishRelay?: (relay: string, event: NostrEvent) => Promise<void>;
	queryRelay?: (relay: string, filter: Filter, timeout: number) => Promise<NostrEvent[]>;
	/** Custom rate limiter instance (optional) */
	rateLimiter?: RateLimiter;
	/** Whether to enable rate limiting (default: true) */
	enableRateLimiting?: boolean;
	/** Whether to enable exponential backoff retries (default: true) */
	enableRetry?: boolean;
}

/**
 * Create a relay pool for the given URLs with rate limiting and retry support.
 */
export function createRelayPool(relayUrls: string[], options: RelayPoolOptions = {}): RelayPool {
	const normalizedRelayUrls = normalizeRelayUrls(relayUrls, 'relay pool');
	const allowedAuthRelays = new Set<string>(
		options.authRelays !== undefined
			? options.authRelays.length > 0
				? normalizeRelayUrls(options.authRelays, 'auth relay')
				: []
			: [MANAGED_RELAY_URL],
	);
	type AuthCapableSimplePoolConstructor = new (options?: {
		automaticallyAuth?: (
			relayUrl: string,
		) => null | ((event: EventTemplate) => Promise<VerifiedEvent>);
	}) => SimplePool;
	const PoolConstructor = SimplePool as unknown as AuthCapableSimplePoolConstructor;
	const pool = new PoolConstructor(
		options.authSigner
			? {
					automaticallyAuth: (relayUrl: string) => {
						const normalized = normalizeSingleRelayUrl(relayUrl);
						if (!normalized || !allowedAuthRelays.has(normalized)) {
							return null;
						}
						const signer = options.authSigner!;
						return async (event: EventTemplate) => {
							if (!isValidNip42AuthTemplate(event, normalized)) {
								throw new RelayError(
									`Refused to sign invalid NIP-42 AUTH challenge for ${normalized}`,
									'connect',
								);
							}
							return signer(event);
						};
					},
				}
			: undefined,
	);
	// Suppress raw relay NOTICE stdout output to prevent ANSI escape injection / JSON corruption.
	const originalEnsureRelay = pool.ensureRelay.bind(pool);
	pool.ensureRelay = (async (url: string, params?: Parameters<SimplePool['ensureRelay']>[1]) => {
		const relay = await originalEnsureRelay(url, params);
		relay.onnotice = () => {};
		return relay;
	}) as typeof pool.ensureRelay;
	const {
		rateLimiter = defaultRateLimiter,
		enableRateLimiting = true,
		enableRetry = true,
	} = options;

	const boundedQuery = (relays: string[], filter: Filter, timeout: number) => {
		const boundedFilter: Filter = {
			...filter,
			limit: Math.min(
				filter.limit ?? HISTORY_LIMITS.maxObservedEvents,
				HISTORY_LIMITS.maxObservedEvents,
			),
		};
		if (relays.length <= 1) {
			return new Promise<NostrEvent[]>((resolve, reject) => {
				const events: NostrEvent[] = [];
				const budget = new RelayObservationBudget();
				let subscription: { close(): void } | undefined;
				let settled = false;
				let closedBeforeEose = false;
				let pendingEose = false;
				const finish = (error?: Error) => {
					if (settled) return;
					settled = true;
					pendingEose = false;
					clearTimeout(deadline);
					subscription?.close();
					if (error) reject(error);
					else resolve(events);
				};
				const deadline = setTimeout(
					() => finish(new RelayError('Relay query timed out', 'query')),
					timeout,
				);
				try {
					subscription = pool.subscribeMany(relays, boundedFilter, {
						maxWait: timeout,
						onevent(event) {
							if (settled) return;
							try {
								if (budget.accept(event)) events.push(event);
							} catch (error) {
								finish(error instanceof Error ? error : new Error('Invalid relay event'));
							}
						},
						oneose: () => {
							if (settled || closedBeforeEose) return;
							// Defer EOSE settlement by a microtask because nostr-tools handleClose()
							// invokes oneose() synchronously immediately before onclose() on connection
							// failure or CLOSED rejection.
							pendingEose = true;
							queueMicrotask(() => {
								if (!settled && !closedBeforeEose && pendingEose) {
									finish();
								}
							});
						},
						onclose: (reasons) => {
							if (settled) return;
							closedBeforeEose = true;
							pendingEose = false;
							const reason = reasons?.[0] ? sanitizeRelayReason(reasons[0]) : undefined;
							finish(
								new RelayError(
									reason
										? `Relay query closed before completion: ${reason}`
										: 'Relay query closed before completion',
									'query',
								),
							);
						},
					});
					// Test transports can deliver synchronously during subscription creation.
					if (settled) subscription.close();
				} catch (error) {
					finish(error instanceof Error ? error : new Error('Relay query failed'));
				}
			});
		}

		// Multi-relay queries isolate each relay's observation budget so one flooded
		// public relay is quarantined locally and its exclusive events are discarded
		// without locking out healthy relays.
		return new Promise<NostrEvent[]>((resolve, reject) => {
			const eventById = new Map<string, NostrEvent>();
			const eventSources = new Map<string, Set<string>>();
			const perRelayBudget = new PerRelayObservationBudget(relays);
			const subscriptions = new Map<string, { close(): void }>();
			const completedRelays = new Set<string>();
			const eoseRelays = new Set<string>();
			const pendingEoseRelays = new Set<string>();
			const closedRelays = new Set<string>();
			let settled = false;

			const discardRelayEvents = (relay: string) => {
				for (const [id, sources] of eventSources) {
					if (sources.delete(relay) && sources.size === 0) {
						eventSources.delete(id);
						eventById.delete(id);
					}
				}
			};

			const collectHealthyEvents = () => {
				const healthy: NostrEvent[] = [];
				for (const [id, event] of eventById) {
					const sources = eventSources.get(id);
					if (!sources) continue;
					for (const source of sources) {
						if (eoseRelays.has(source) && !perRelayBudget.isQuarantined(source)) {
							healthy.push(event);
							break;
						}
					}
				}
				return healthy;
			};

			const closeAll = () => {
				for (const sub of subscriptions.values()) {
					try {
						sub.close();
					} catch {
						// Ignore close errors
					}
				}
				subscriptions.clear();
			};

			const finish = (error?: Error) => {
				if (settled) return;
				settled = true;
				pendingEoseRelays.clear();
				clearTimeout(deadline);
				closeAll();
				if (error) reject(error);
				else resolve(collectHealthyEvents());
			};

			const maybeResolve = () => {
				if (settled || completedRelays.size < relays.length) return;
				if (eoseRelays.size > 0) {
					finish();
				} else if (perRelayBudget.allQuarantined()) {
					finish(new RelayObservationLimitError());
				} else {
					finish(new RelayError('Relay query closed before completion', 'query'));
				}
			};

			const markRelayDone = (relay: string, sawEose: boolean) => {
				if (completedRelays.has(relay)) return;
				pendingEoseRelays.delete(relay);
				completedRelays.add(relay);
				if (sawEose && !perRelayBudget.isQuarantined(relay) && !closedRelays.has(relay)) {
					eoseRelays.add(relay);
				} else {
					discardRelayEvents(relay);
				}
				const sub = subscriptions.get(relay);
				if (sub) {
					subscriptions.delete(relay);
					try {
						sub.close();
					} catch {
						// Ignore close errors
					}
				}
				maybeResolve();
			};

			const deadline = setTimeout(() => {
				if (eoseRelays.size > 0) finish();
				else finish(new RelayError('Relay query timed out', 'query'));
			}, timeout);

			for (const relay of relays) {
				if (settled) break;
				try {
					const sub = pool.subscribeMany([relay], boundedFilter, {
						maxWait: timeout,
						onevent(event) {
							if (settled || completedRelays.has(relay)) return;
							try {
								const result = perRelayBudget.acceptFromRelay(relay, event);
								if (result.evictedIds.length > 0) {
									for (const evictedId of result.evictedIds) {
										eventById.delete(evictedId);
										eventSources.delete(evictedId);
									}
								}
								if (result.quarantined || perRelayBudget.isQuarantined(relay)) {
									discardRelayEvents(relay);
									markRelayDone(relay, false);
									return;
								}
								if (result.accepted) {
									eventById.set(event.id, event);
									let sources = eventSources.get(event.id);
									if (!sources) {
										sources = new Set<string>();
										eventSources.set(event.id, sources);
									}
									sources.add(relay);
								} else if (eventById.has(event.id)) {
									eventSources.get(event.id)?.add(relay);
								}
							} catch (error) {
								if (perRelayBudget.allQuarantined()) {
									finish(error instanceof Error ? error : new Error('Invalid relay event'));
								} else {
									discardRelayEvents(relay);
									markRelayDone(relay, false);
								}
							}
						},
						oneose: () => {
							if (settled || completedRelays.has(relay) || closedRelays.has(relay)) return;
							pendingEoseRelays.add(relay);
							queueMicrotask(() => {
								if (
									!settled &&
									!completedRelays.has(relay) &&
									!closedRelays.has(relay) &&
									pendingEoseRelays.has(relay)
								) {
									pendingEoseRelays.delete(relay);
									markRelayDone(relay, true);
								}
							});
						},
						onclose: () => {
							if (settled || completedRelays.has(relay)) return;
							closedRelays.add(relay);
							pendingEoseRelays.delete(relay);
							markRelayDone(relay, false);
						},
					});
					if (settled || completedRelays.has(relay)) {
						sub.close();
					} else {
						subscriptions.set(relay, sub);
					}
				} catch {
					closedRelays.add(relay);
					markRelayDone(relay, false);
				}
			}
		});
	};

	const publishTo = async (
		targetRelays: string[],
		event: NostrEvent,
		required = Math.floor(targetRelays.length / 2) + 1,
	) => {
		for (const relay of targetRelays) {
			if (!normalizedRelayUrls.includes(relay))
				throw new RelayError(`Relay is not configured: ${relay}`, 'publish');
		}
		return publishWithQuorum(
			targetRelays,
			event,
			async (relay) => {
				const publishOperation = async () => {
					if (enableRateLimiting) await rateLimiter.waitForSlot();
					try {
						if (options.publishRelay) await options.publishRelay(relay, event);
						else {
							const publication = pool.publish([relay], event)[0];
							if (!publication) throw new Error(`No publication promise created for ${relay}`);
							const result = await publication;
							if (result.startsWith('connection failure:')) throw new Error(result);
						}
					} catch (error) {
						if (parseNip20Reason(error).code !== 'duplicate') throw error;
						try {
							const matches = options.queryRelay
								? await options.queryRelay(relay, { ids: [event.id] }, 2000)
								: await boundedQuery([relay], { ids: [event.id] }, 2000);
							if (matches.some((candidate) => isByteIdenticalVerifiedEvent(candidate, event)))
								return;
						} catch {
							// Confirmation failure does not prove permanent rejection.
						}
						throw error;
					}
				};
				if (enableRetry) await withPublishBackoff(publishOperation);
				else await publishOperation();
			},
			required,
		);
	};

	return {
		relays: normalizedRelayUrls,
		pool,

		subscribe(filter, onEvent, onEose) {
			const params: { onevent: (event: NostrEvent) => void; oneose?: () => void } = {
				onevent: (event) => onEvent(event as NostrEvent),
			};
			if (onEose) {
				params.oneose = onEose;
			}
			const sub = pool.subscribeMany(normalizedRelayUrls, filter, params);
			return { close: () => sub.close() };
		},

		async publish(event) {
			return publishTo(normalizedRelayUrls, event);
		},

		publishTo,

		async query(filter, timeout = 5000) {
			const queryOperation = async (): Promise<NostrEvent[]> => {
				// Rate limit before querying
				if (enableRateLimiting) {
					await rateLimiter.waitForSlot();
				}
				return boundedQuery(normalizedRelayUrls, filter, timeout);
			};

			try {
				if (enableRetry) {
					return await withQueryBackoff(queryOperation, {
						retry: (error) =>
							!(error instanceof RelayObservationLimitError) && !isPermanentError(error),
					});
				}
				return await queryOperation();
			} catch (err) {
				const originalError = err instanceof Error ? err : new Error(String(err));
				throw new RelayError(
					`Query failed after retries: ${originalError.message}`,
					'query',
					originalError,
				);
			}
		},

		close() {
			pool.close(normalizedRelayUrls);
		},

		resetRateLimiter() {
			rateLimiter.reset();
		},
	};
}

/**
 * Create a filter for fetching Redshift Gift Wrap events addressed to a pubkey.
 *
 * Filters by:
 * - kind: 1059 (Gift Wrap)
 * - p-tag: recipient pubkey
 * - t-tag: "redshift-secrets" (to only get Redshift events, not DMs, etc.)
 */
export function filterGiftWrapHistory(pubkey: string): Filter {
	return {
		...filterGiftWraps(pubkey),
		limit: HISTORY_LIMITS.maxObservedEvents,
	};
}

export function filterGiftWraps(pubkey: string, since?: number): Filter {
	const filter: Filter = {
		kinds: [NostrKinds.GIFT_WRAP],
		'#p': [pubkey],
		'#t': [REDSHIFT_TYPE_TAG],
	};

	if (since !== undefined) {
		filter.since = since;
	}

	return filter;
}

/**
 * Given a list of unwrapped rumor events, return only the latest
 * event for each unique d-tag.
 *
 * This implements the "replaceable event" logic: newer events
 * (higher created_at) replace older ones with the same d-tag.
 */
export function getLatestByDTag(
	events: Array<NostrEvent | UnsignedEvent>,
): Record<string, NostrEvent | UnsignedEvent> {
	const latest: Record<string, NostrEvent | UnsignedEvent> = {};

	for (const event of events) {
		const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
		if (!dTag) continue;

		const existing = latest[dTag];
		if (!existing) {
			latest[dTag] = event;
			continue;
		}
		const eventId = 'id' in event ? event.id : JSON.stringify(event);
		const existingId = 'id' in existing ? existing.id : JSON.stringify(existing);
		if (
			compareSecretVersions(
				{ createdAt: event.created_at, eventId },
				{ createdAt: existing.created_at, eventId: existingId },
			) > 0
		) {
			latest[dTag] = event;
		}
	}

	return latest;
}

/**
 * Create a filter for fetching deletion events.
 */
export function filterDeletions(pubkey: string, since?: number): Filter {
	const filter: Filter = {
		kinds: [NostrKinds.DELETION],
		authors: [pubkey],
	};

	if (since !== undefined) {
		filter.since = since;
	}

	return filter;
}
