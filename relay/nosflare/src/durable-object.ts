import {
	AUTH_REQUIRED,
	AUTH_TIMEOUT_MS,
	MAX_AGGREGATE_SUBSCRIPTION_BYTES,
	MAX_AUTH_ATTEMPTS,
	MAX_MESSAGE_LENGTH,
	MAX_PREAUTH_HANDSHAKE_MS,
	MAX_PRINCIPAL_SUBSCRIPTIONS,
	MAX_QUERY_CACHE_BYTES,
	MAX_QUERY_CACHE_ENTRY_BYTES,
	MAX_QUERY_CACHE_INDEX_ENTRIES,
	PAY_TO_RELAY_ENABLED,
	PREAUTH_RATE_LIMIT,
	PUBKEY_RATE_LIMIT,
	REQ_RATE_LIMIT,
	checkValidNip05,
	containsBlockedContent,
	excludedRateLimitKinds,
	isEventKindAllowed,
	isPubkeyAllowed,
	isTagAllowed,
} from './config';
import { isNostrEvent } from './event-verifier';
import { PrincipalQuotaRegistry } from './principal-quota';
import {
	REDSHIFT_GIFT_WRAP_KIND,
	authorizeEventWrite,
	authorizeReadFilters,
	getRedshiftRecipient,
	normalizeAuthRelayUrl,
	sanitizeReadFilters,
	validateEventLimits,
	validateMessageByteLength,
} from './relay-policy';
import {
	hasPaidForRelay,
	processEvent,
	queryEvents,
	validateNIP05FromKind0,
	verifyEventSignature,
} from './relay-worker';
import {
	type DOBroadcastRequest,
	type Env,
	type NostrEvent,
	type NostrFilter,
	type QueryResult,
	RateLimiter,
	type WebSocketSession,
	getTagFilterEntries,
} from './types';

// Session attachment data structure (minimal - auth state stored in session)
interface SessionAttachment {
	sessionId: string;
	bookmark: string;
	host: string;
	relayUrl: string;
	doName: string;
	connectedAt?: number;
	clientKey?: string;
	authenticatedPubkey?: string;
	hasPaid?: boolean;
}

// Cache entry interface with access tracking and memory accounting
interface CacheEntry {
	result: QueryResult;
	timestamp: number;
	accessCount: number;
	lastAccessed: number;
	byteSize: number;
}

// Payment cache entry
interface PaymentCacheEntry {
	hasPaid: boolean;
	timestamp: number;
}

interface QuotaRequest {
	action: string;
	principal?: string;
	sessionId?: string;
	subscriptionId?: string;
	subscriptionIds?: string[];
	clientKey?: string;
}

interface QuotaResponse {
	allowed: boolean;
	validSubscriptionIds?: string[];
}

export interface RelayPolicyOverrides {
	payToRelayEnabled?: boolean;
	checkValidNip05?: boolean;
	isPubkeyAllowedFn?: (pubkey: string) => boolean;
	validateNip05Fn?: (pubkey: string, env: Env) => Promise<boolean>;
	verifySignatureFn?: (event: NostrEvent) => Promise<boolean>;
	queryEventsFn?: (filters: NostrFilter[], bookmark: string, env: Env) => Promise<QueryResult>;
	processEventFn?: (
		event: NostrEvent,
		env: Env,
		accountPrincipal?: string,
	) => Promise<{ success: boolean; message: string; bookmark?: string }>;
}

// Maximum number of processed event entries to retain
const MAX_PROCESSED_EVENTS = 10000;
// TTL for processed event entries (5 minutes)
const PROCESSED_EVENTS_TTL = 5 * 60 * 1000;
// Maximum AUTH event content length and tags count
const MAX_AUTH_CONTENT_BYTES = 1024;
const MAX_AUTH_EVENT_TAGS = 16;
// Bounded page size for orphaned subscription cleanup
const ORPHAN_CLEANUP_PAGE_SIZE = 128;
const TEXT_ENCODER = new TextEncoder();

export class RelayWebSocket implements DurableObject {
	private sessions: Map<string, WebSocketSession>;
	private sessionQueues: Map<string, Promise<void>> = new Map();
	private subscriptionByteSizes: Map<string, number> = new Map();
	private aggregateSubscriptionBytes = 0;
	private env: Env;
	private state: DurableObjectState;
	private policy: RelayPolicyOverrides;
	private region: string;
	private doId: string;
	private doName: string;
	private processedEvents: Map<string, number> = new Map(); // eventId -> timestamp (FIFO order)
	private principalQuotas = new PrincipalQuotaRegistry(
		PUBKEY_RATE_LIMIT,
		REQ_RATE_LIMIT,
		MAX_PRINCIPAL_SUBSCRIPTIONS,
	);

	// Query cache for REQ messages
	private queryCache: Map<string, CacheEntry> = new Map();
	private queryCacheBytes = 0;
	private cacheWriteEpoch = 0;
	private readonly QUERY_CACHE_TTL = 60000;
	private readonly MAX_CACHE_SIZE = 100;

	// Query cache index (indexKey -> Set<cacheKey>) and reverse index (cacheKey -> Set<indexKey>)
	private queryCacheIndex: Map<string, Set<string>> = new Map();
	private queryCacheReverseIndex: Map<string, Set<string>> = new Map();

	// Active queries for deduplication (keyed by `${writeEpoch}:${cacheKey}`)
	private activeQueries: Map<string, Promise<QueryResult>> = new Map();

	// Payment status cache (short TTL, bypassed on AUTH and invalidated on revocation)
	private paymentCache: Map<string, PaymentCacheEntry> = new Map();
	private readonly PAYMENT_CACHE_TTL = 15000;

	// Alarm and cleanup configuration
	private readonly IDLE_TIMEOUT = 5 * 60 * 1000; // 5 minutes
	private lastActivityTime: number = Date.now();

	// Define allowed endpoints
	private static readonly ALLOWED_ENDPOINTS = [
		'relay-WNAM-primary', // Western North America
		'relay-ENAM-primary', // Eastern North America
		'relay-WEUR-primary', // Western Europe
		'relay-EEUR-primary', // Eastern Europe
		'relay-APAC-primary', // Asia-Pacific
		'relay-OC-primary', // Oceania
		'relay-SAM-primary', // South America (redirects to enam)
		'relay-AFR-primary', // Africa (redirects to weur)
		'relay-ME-primary', // Middle East (redirects to eeur)
	];

	// Map endpoints to their proper location hints
	private static readonly ENDPOINT_HINTS: Record<string, string> = {
		'relay-WNAM-primary': 'wnam',
		'relay-ENAM-primary': 'enam',
		'relay-WEUR-primary': 'weur',
		'relay-EEUR-primary': 'eeur',
		'relay-APAC-primary': 'apac',
		'relay-OC-primary': 'oc',
		'relay-SAM-primary': 'enam', // SAM redirects to ENAM
		'relay-AFR-primary': 'weur', // AFR redirects to WEUR
		'relay-ME-primary': 'eeur', // ME redirects to EEUR
	};

	constructor(state: DurableObjectState, env: Env, policyOverrides: RelayPolicyOverrides = {}) {
		this.state = state;
		this.sessions = new Map();
		this.env = env;
		this.policy = policyOverrides;
		this.doId = crypto.randomUUID();
		this.region = 'unknown';
		this.doName = 'unknown';
		this.processedEvents = new Map();
		this.queryCache = new Map();
		this.queryCacheIndex = new Map();
		this.queryCacheReverseIndex = new Map();
		this.activeQueries = new Map();
		this.paymentCache = new Map();
		this.lastActivityTime = Date.now();
	}

	private get payToRelayEnabled(): boolean {
		return this.policy.payToRelayEnabled ?? PAY_TO_RELAY_ENABLED;
	}

	private get nip05Enabled(): boolean {
		return this.policy.checkValidNip05 ?? checkValidNip05;
	}

	private checkPubkeyAllowed(pubkey: string): boolean {
		return this.policy.isPubkeyAllowedFn
			? this.policy.isPubkeyAllowedFn(pubkey)
			: isPubkeyAllowed(pubkey);
	}

	private async checkNip05Valid(pubkey: string): Promise<boolean> {
		return this.policy.validateNip05Fn
			? this.policy.validateNip05Fn(pubkey, this.env)
			: validateNIP05FromKind0(pubkey, this.env);
	}

	private async verifySignature(event: NostrEvent): Promise<boolean> {
		return this.policy.verifySignatureFn
			? this.policy.verifySignatureFn(event)
			: verifyEventSignature(event);
	}

	private async runQueryEvents(filters: NostrFilter[], bookmark: string): Promise<QueryResult> {
		return this.policy.queryEventsFn
			? this.policy.queryEventsFn(filters, bookmark, this.env)
			: queryEvents(filters, bookmark, this.env);
	}

	private async runProcessEvent(
		event: NostrEvent,
		accountPrincipal: string,
	): Promise<{ success: boolean; message: string; bookmark?: string }> {
		if (this.policy.processEventFn) {
			return this.policy.processEventFn(event, this.env, accountPrincipal);
		}
		return processEvent(event, this.env, accountPrincipal, {
			checkNip05: this.nip05Enabled,
			validateNip05Fn: this.policy.validateNip05Fn,
		});
	}

	// Serialize per-session mutations so CLOSE / webSocketClose cannot interleave across awaits
	private enqueueSessionOp(sessionId: string, op: () => Promise<void>): Promise<void> {
		const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
		const next = previous
			.catch(() => {
				// Previous op errors must not break subsequent cleanup/operations
			})
			.then(op);
		const tracked = next.finally(() => {
			if (this.sessionQueues.get(sessionId) === tracked) {
				this.sessionQueues.delete(sessionId);
			}
		});
		this.sessionQueues.set(sessionId, tracked);
		return tracked;
	}

	// O(1) bounded FIFO insertion into processedEvents
	private markEventProcessed(eventId: string): void {
		if (this.processedEvents.has(eventId)) {
			this.processedEvents.delete(eventId);
		}
		this.processedEvents.set(eventId, Date.now());
		while (this.processedEvents.size > MAX_PROCESSED_EVENTS) {
			const oldestKey = this.processedEvents.keys().next().value;
			if (oldestKey === undefined) break;
			this.processedEvents.delete(oldestKey);
		}
	}

	private subscriptionByteKey(sessionId: string, subscriptionId: string): string {
		return `${sessionId}\0${subscriptionId}`;
	}

	private setSubscriptionByteSize(
		sessionId: string,
		subscriptionId: string,
		byteSize: number,
	): void {
		const key = this.subscriptionByteKey(sessionId, subscriptionId);
		const previous = this.subscriptionByteSizes.get(key) ?? 0;
		this.aggregateSubscriptionBytes = Math.max(
			0,
			this.aggregateSubscriptionBytes - previous + byteSize,
		);
		this.subscriptionByteSizes.set(key, byteSize);
	}

	private deleteSubscriptionByteSize(sessionId: string, subscriptionId: string): void {
		const key = this.subscriptionByteKey(sessionId, subscriptionId);
		const previous = this.subscriptionByteSizes.get(key);
		if (previous !== undefined) {
			this.aggregateSubscriptionBytes = Math.max(0, this.aggregateSubscriptionBytes - previous);
			this.subscriptionByteSizes.delete(key);
		}
	}

	private releaseSessionByteSizes(sessionId: string): void {
		const prefix = `${sessionId}\0`;
		for (const [key, size] of this.subscriptionByteSizes) {
			if (key.startsWith(prefix)) {
				this.aggregateSubscriptionBytes = Math.max(0, this.aggregateSubscriptionBytes - size);
				this.subscriptionByteSizes.delete(key);
			}
		}
	}

	private estimateQueryResultBytes(cacheKey: string, result: QueryResult): number {
		let bytes = cacheKey.length * 2 + 128;
		for (const event of result.events) {
			bytes += 256 + event.content.length * 2;
			for (const tag of event.tags) {
				for (const part of tag) {
					bytes += part.length * 2 + 16;
				}
			}
		}
		return bytes;
	}

	private isGlobalCacheable(filters: NostrFilter[]): boolean {
		// Never cache mutable kind-1059 secret queries in un-invalidatable Cloudflare caches.default
		for (const filter of filters) {
			if (!filter.kinds || filter.kinds.length === 0) return false;
			if (filter.kinds.includes(REDSHIFT_GIFT_WRAP_KIND)) return false;
		}
		return true;
	}

	// Alarm handler - called when scheduled alarm fires
	async alarm(): Promise<void> {
		console.log(`Alarm triggered for DO ${this.doName}`);

		const now = Date.now();
		const idleTime = now - this.lastActivityTime;

		// Get active WebSocket count
		const activeWebSockets = this.state.getWebSockets();
		const activeCount = activeWebSockets.length;

		console.log(`DO ${this.doName} - Active WebSockets: ${activeCount}, Idle time: ${idleTime}ms`);

		// If no active connections, clean up and only reschedule if orphaned keys remain
		if (activeCount === 0) {
			console.log(`Cleaning up DO ${this.doName} - no active connections`);
			const hasMoreOrphans = await this.cleanup();
			if (hasMoreOrphans) {
				await this.state.storage.setAlarm(now + MAX_PREAUTH_HANDSHAKE_MS);
			}
			return;
		}

		// Close unauthenticated sockets that exceeded the NIP-42 handshake deadline,
		// and renew active authenticated sessions + subscription leases.
		let hasPreAuthSockets = false;
		let earliestPreAuthDeadline = Number.POSITIVE_INFINITY;
		for (const ws of activeWebSockets) {
			const attachment = ws.deserializeAttachment() as SessionAttachment | null;
			if (!attachment) continue;

			if (!attachment.authenticatedPubkey) {
				if (AUTH_REQUIRED) {
					const connectedAt = attachment.connectedAt ?? 0;
					if (connectedAt === 0 || now - connectedAt >= MAX_PREAUTH_HANDSHAKE_MS) {
						await this.forceCloseSession(ws, attachment, 1008, 'Authentication timeout');
					} else {
						hasPreAuthSockets = true;
						const deadline = connectedAt + MAX_PREAUTH_HANDSHAKE_MS;
						if (deadline < earliestPreAuthDeadline) {
							earliestPreAuthDeadline = deadline;
						}
					}
				}
				continue;
			}

			// Authenticated session: verify access controls & renew durable leases
			const pubkey = attachment.authenticatedPubkey;
			if (!this.checkPubkeyAllowed(pubkey)) {
				await this.forceCloseSession(ws, attachment, 1008, 'Pubkey not allowed');
				continue;
			}

			if (this.payToRelayEnabled) {
				const stillPaid = await hasPaidForRelay(pubkey, this.env, true);
				this.setCachedPaymentStatus(pubkey, stillPaid);
				if (!stillPaid) {
					await this.forceCloseSession(ws, attachment, 1008, 'Payment required');
					continue;
				}
			}

			await this.enqueueSessionOp(attachment.sessionId, async () => {
				const session = await this.getOrRestoreSession(ws, attachment, false);
				if (!session || session.closed || !session.authenticatedPubkey) return;

				const subIds = Array.from(session.subscriptions.keys());
				const renewal = await this.applyDurableQuotaResponse({
					action: 'renew-session',
					principal: session.authenticatedPubkey,
					sessionId: session.id,
					subscriptionIds: subIds,
					...(session.clientKey ? { clientKey: session.clientKey } : {}),
				});

				if (!renewal.allowed) {
					await this.forceCloseSessionUnlocked(ws, attachment, 1008, 'Session quota expired');
					return;
				}

				const validSet = new Set(renewal.validSubscriptionIds ?? []);
				let subscriptionsChanged = false;
				for (const subId of subIds) {
					if (!validSet.has(subId)) {
						session.subscriptions.delete(subId);
						this.deleteSubscriptionByteSize(session.id, subId);
						this.principalQuotas.releaseSubscription(
							session.authenticatedPubkey,
							session.id,
							subId,
						);
						this.sendClosed(ws, subId, 'rate-limited: subscription lease expired');
						subscriptionsChanged = true;
					}
				}

				if (subscriptionsChanged) {
					if (session.subscriptions.size === 0) {
						await this.deleteSubscriptions(session.id);
					} else {
						await this.saveSubscriptions(session.id, session.subscriptions);
					}
				}
			});
		}

		// Clean up processedEvents and run a bounded orphan sweep even while sockets are active
		this.cleanupProcessedEvents();
		await this.cleanupOrphanedSubscriptions(1);

		// Re-check active WebSockets in case all were closed during alarm
		if (this.state.getWebSockets().length === 0) {
			const hasMoreOrphans = await this.cleanup();
			if (hasMoreOrphans) {
				await this.state.storage.setAlarm(Date.now() + MAX_PREAUTH_HANDSHAKE_MS);
			}
			return;
		}

		// Schedule next cleanup check aligned with earliest pre-auth deadline
		let alarmDelay = this.IDLE_TIMEOUT;
		if (hasPreAuthSockets) {
			const remainingPreAuth = Math.max(1000, earliestPreAuthDeadline - Date.now());
			alarmDelay = Math.min(this.IDLE_TIMEOUT, MAX_PREAUTH_HANDSHAKE_MS, remainingPreAuth);
		}
		const nextAlarm = Date.now() + alarmDelay;
		await this.state.storage.setAlarm(nextAlarm);
		console.log(`Next alarm scheduled for DO ${this.doName} in ${alarmDelay}ms`);
	}

	private async forceCloseSession(
		ws: WebSocket,
		attachment: SessionAttachment,
		code: number,
		reason: string,
	): Promise<void> {
		const existing = this.sessions.get(attachment.sessionId);
		if (existing) existing.closed = true;
		await this.enqueueSessionOp(attachment.sessionId, async () => {
			await this.forceCloseSessionUnlocked(ws, attachment, code, reason);
		});
	}

	private async forceCloseSessionUnlocked(
		ws: WebSocket,
		attachment: SessionAttachment,
		code: number,
		reason: string,
	): Promise<void> {
		const session = this.sessions.get(attachment.sessionId);
		if (session) {
			session.closed = true;
			for (const subId of session.subscriptions.keys()) {
				this.sendClosed(ws, subId, reason);
			}
		}
		this.sessions.delete(attachment.sessionId);
		this.releaseSessionByteSizes(attachment.sessionId);
		this.principalQuotas.releaseSession(attachment.sessionId);
		await this.applyDurableQuota({
			action: attachment.authenticatedPubkey ? 'release-session' : 'release-preauth',
			...(attachment.authenticatedPubkey ? { principal: attachment.authenticatedPubkey } : {}),
			sessionId: attachment.sessionId,
		});
		await this.deleteSubscriptions(attachment.sessionId);
		try {
			ws.close(code, reason);
		} catch {
			// Socket already closed.
		}
	}

	// Cleanup method to clear caches and sessions. Returns true if more orphaned keys remain.
	private async cleanup(): Promise<boolean> {
		console.log(`Running cleanup for DO ${this.doName}`);

		// Clear in-memory caches
		this.queryCache.clear();
		this.queryCacheBytes = 0;
		this.queryCacheIndex.clear();
		this.queryCacheReverseIndex.clear();
		this.activeQueries.clear();
		this.paymentCache.clear();
		this.processedEvents.clear();

		// Clear sessions and identity-scoped quota state.
		this.sessions.clear();
		this.subscriptionByteSizes.clear();
		this.aggregateSubscriptionBytes = 0;
		this.principalQuotas = new PrincipalQuotaRegistry(
			PUBKEY_RATE_LIMIT,
			REQ_RATE_LIMIT,
			MAX_PRINCIPAL_SUBSCRIPTIONS,
		);

		// Clean up orphaned subscription storage data (bounded pages)
		const hasMoreOrphans = await this.cleanupOrphanedSubscriptions(4);

		console.log(`Cleanup complete for DO ${this.doName}`);
		return hasMoreOrphans;
	}

	// Clean up processedEvents map to prevent unbounded growth
	private cleanupProcessedEvents(): void {
		const now = Date.now();
		const cutoff = now - PROCESSED_EVENTS_TTL;

		// Remove entries older than TTL
		for (const [eventId, timestamp] of this.processedEvents) {
			if (timestamp < cutoff) {
				this.processedEvents.delete(eventId);
			}
		}

		// FIFO eviction if still over limit
		while (this.processedEvents.size > MAX_PROCESSED_EVENTS) {
			const oldestKey = this.processedEvents.keys().next().value;
			if (oldestKey === undefined) break;
			this.processedEvents.delete(oldestKey);
		}
	}

	// Remove orphaned subscription data from storage using bounded pagination.
	// Returns true if additional pages may still remain.
	private async cleanupOrphanedSubscriptions(maxPages = 4): Promise<boolean> {
		try {
			if (typeof this.state.storage.list !== 'function') return false;

			// Get current active WebSocket sessions
			const activeWebSockets = this.state.getWebSockets();
			const activeSessionIds = new Set<string>();

			for (const ws of activeWebSockets) {
				const attachment = ws.deserializeAttachment() as SessionAttachment | null;
				if (attachment) {
					activeSessionIds.add(attachment.sessionId);
				}
			}

			let startAfter: string | undefined;
			let totalDeleted = 0;
			let hasMore = false;

			for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
				const page = await this.state.storage.list({
					prefix: 'subs:',
					limit: ORPHAN_CLEANUP_PAGE_SIZE,
					...(startAfter ? { startAfter } : {}),
				});
				if (page.size === 0) break;

				let lastKey: string | undefined;
				const keysToDelete: string[] = [];
				for (const [key] of page) {
					lastKey = key;
					const sessionId = key.substring(5);
					if (!activeSessionIds.has(sessionId)) {
						keysToDelete.push(key);
					}
				}

				if (keysToDelete.length > 0) {
					await this.state.storage.delete(keysToDelete);
					totalDeleted += keysToDelete.length;
				}

				if (page.size < ORPHAN_CLEANUP_PAGE_SIZE || !lastKey) {
					hasMore = false;
					break;
				}
				startAfter = lastKey;
				hasMore = true;
			}

			if (totalDeleted > 0) {
				console.log(`Cleaned up ${totalDeleted} orphaned subscription entries`);
			}
			return hasMore;
		} catch (error) {
			console.error('Error cleaning up orphaned subscriptions:', error);
			return false;
		}
	}

	// Schedule or pull alarm forward so pre-auth deadlines are enforced within lease TTL
	private async scheduleAlarmIfNeeded(maxDelayMs = this.IDLE_TIMEOUT): Promise<void> {
		const existingAlarm = await this.state.storage.getAlarm();
		const targetAlarm = Date.now() + maxDelayMs;

		if (existingAlarm === null || existingAlarm > targetAlarm) {
			await this.state.storage.setAlarm(targetAlarm);
			console.log(`Scheduled alarm for DO ${this.doName} in ${maxDelayMs}ms`);
		}
	}

	// Storage helper methods for subscriptions
	private async saveSubscriptions(
		sessionId: string,
		subscriptions: Map<string, NostrFilter[]>,
	): Promise<void> {
		const key = `subs:${sessionId}`;
		if (subscriptions.size === 0) {
			await this.state.storage.delete(key);
			return;
		}
		const data = Array.from(subscriptions.entries());
		await this.state.storage.put(key, data);
	}

	private async loadSubscriptions(sessionId: string): Promise<Map<string, NostrFilter[]>> {
		const key = `subs:${sessionId}`;
		const data = await this.state.storage.get<[string, NostrFilter[]][]>(key);
		return new Map(data || []);
	}

	private async deleteSubscriptions(sessionId: string): Promise<void> {
		const key = `subs:${sessionId}`;
		await this.state.storage.delete(key);
	}

	// Payment cache methods
	private async getCachedPaymentStatus(pubkey: string): Promise<boolean | null> {
		const cached = this.paymentCache.get(pubkey);
		if (cached && Date.now() - cached.timestamp < this.PAYMENT_CACHE_TTL) {
			return cached.hasPaid;
		}
		// Remove expired entry
		if (cached) {
			this.paymentCache.delete(pubkey);
		}
		return null;
	}

	private setCachedPaymentStatus(pubkey: string, hasPaid: boolean): void {
		this.paymentCache.set(pubkey, {
			hasPaid,
			timestamp: Date.now(),
		});

		// Clean up old payment cache entries if too large
		if (this.paymentCache.size > 1000) {
			const sortedEntries = Array.from(this.paymentCache.entries()).sort(
				(a, b) => a[1].timestamp - b[1].timestamp,
			);

			// Remove oldest 20%
			const toRemove = Math.floor(this.paymentCache.size * 0.2);
			for (let i = 0; i < toRemove; i++) {
				this.paymentCache.delete(sortedEntries[i][0]);
			}
		}
	}

	private async applyDurableQuotaResponse(request: QuotaRequest): Promise<QuotaResponse> {
		try {
			const id = this.env.PRINCIPAL_QUOTA.idFromName('global');
			const response = await this.env.PRINCIPAL_QUOTA.get(id).fetch(
				new Request('https://quota.internal/', {
					method: 'POST',
					body: JSON.stringify(request),
				}),
			);
			if (!response.ok) return { allowed: false };
			const result = (await response.json()) as {
				allowed?: unknown;
				validSubscriptionIds?: unknown;
			};
			return {
				allowed: result.allowed === true,
				...(Array.isArray(result.validSubscriptionIds)
					? {
							validSubscriptionIds: result.validSubscriptionIds.filter(
								(id): id is string => typeof id === 'string',
							),
						}
					: {}),
			};
		} catch (error) {
			console.error('Durable quota coordinator failed:', error);
			return { allowed: false };
		}
	}

	private async applyDurableQuota(request: QuotaRequest): Promise<boolean> {
		const response = await this.applyDurableQuotaResponse(request);
		return response.allowed;
	}

	// Helper to generate global cache key
	private async generateGlobalCacheKey(filters: NostrFilter[], bookmark: string): Promise<string> {
		const cacheData = JSON.stringify({ filters, bookmark });
		const buffer = TEXT_ENCODER.encode(cacheData);
		const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
		return `https://nosflare-query-cache/${hashHex}`;
	}

	private deleteQueryCacheEntry(cacheKey: string): void {
		const existing = this.queryCache.get(cacheKey);
		if (existing) {
			this.queryCacheBytes = Math.max(0, this.queryCacheBytes - existing.byteSize);
			this.queryCache.delete(cacheKey);
		}
		this.removeFromCacheIndex(cacheKey);
	}

	private putQueryCache(cacheKey: string, filters: NostrFilter[], result: QueryResult): void {
		const byteSize = this.estimateQueryResultBytes(cacheKey, result);
		if (byteSize > MAX_QUERY_CACHE_ENTRY_BYTES) {
			return;
		}

		// Replace any existing entry cleanly first
		if (this.queryCache.has(cacheKey)) {
			this.deleteQueryCacheEntry(cacheKey);
		}

		const now = Date.now();
		this.queryCache.set(cacheKey, {
			result,
			timestamp: now,
			accessCount: 1,
			lastAccessed: now,
			byteSize,
		});
		this.queryCacheBytes += byteSize;
		this.addToCacheIndex(cacheKey, filters);

		if (
			this.queryCache.size > this.MAX_CACHE_SIZE ||
			this.queryCacheBytes > MAX_QUERY_CACHE_BYTES
		) {
			this.cleanupQueryCache();
		}
	}

	// Query cache methods with write-epoch deduplication and memory-bounded local cache
	private async getCachedOrQuery(filters: NostrFilter[], bookmark: string): Promise<QueryResult> {
		const cacheKey = JSON.stringify({ filters, bookmark });
		const startEpoch = this.cacheWriteEpoch;
		const activeKey = `${startEpoch}:${cacheKey}`;
		const globalCacheable = this.isGlobalCacheable(filters);

		// Check if identical query from the same write epoch is in flight (deduplication)
		const inFlight = this.activeQueries.get(activeKey);
		if (inFlight) {
			console.log('Returning in-flight query result (deduplication)');
			return await inFlight;
		}

		// Check local cache first
		const cached = this.queryCache.get(cacheKey);
		if (cached && Date.now() - cached.timestamp < this.QUERY_CACHE_TTL) {
			console.log('Returning locally cached query result');
			cached.accessCount++;
			cached.lastAccessed = Date.now();
			return cached.result;
		}
		if (cached) {
			this.deleteQueryCacheEntry(cacheKey);
		}

		// Only consult Cloudflare global cache for non-kind-1059 queries (never for mutable secrets)
		if (globalCacheable && typeof caches !== 'undefined') {
			try {
				const globalCache = caches.default;
				const globalCacheKey = await this.generateGlobalCacheKey(filters, bookmark);
				const globalCached = await globalCache.match(globalCacheKey);

				if (globalCached) {
					console.log('Returning globally cached query result');
					const result = (await globalCached.json()) as QueryResult;
					if (this.cacheWriteEpoch === startEpoch) {
						this.putQueryCache(cacheKey, filters, result);
					}
					return result;
				}
			} catch (error) {
				console.error('Error checking global cache:', error);
			}
		}

		// Execute query and track as active for this write epoch
		const queryPromise = this.runQueryEvents(filters, bookmark);
		this.activeQueries.set(activeKey, queryPromise);

		try {
			const result = await queryPromise;

			// Guard against stale cache repopulation if a write occurred while the query was in flight
			if (this.cacheWriteEpoch === startEpoch) {
				this.putQueryCache(cacheKey, filters, result);

				if (globalCacheable && typeof caches !== 'undefined') {
					try {
						const globalCache = caches.default;
						const globalCacheKey = await this.generateGlobalCacheKey(filters, bookmark);
						const response = new Response(JSON.stringify(result), {
							headers: {
								'Content-Type': 'application/json',
								'Cache-Control': 'public, max-age=300',
							},
						});
						await globalCache.put(globalCacheKey, response);
					} catch (error) {
						console.error('Error storing in global cache:', error);
					}
				}
			}

			return result;
		} finally {
			this.activeQueries.delete(activeKey);
		}
	}

	private cleanupQueryCache(): void {
		const now = Date.now();
		for (const [key, entry] of this.queryCache.entries()) {
			if (now - entry.timestamp > this.QUERY_CACHE_TTL) {
				this.deleteQueryCacheEntry(key);
			}
		}

		if (
			this.queryCache.size > this.MAX_CACHE_SIZE ||
			this.queryCacheBytes > MAX_QUERY_CACHE_BYTES
		) {
			const entries = Array.from(this.queryCache.entries());
			const scoredEntries = entries.map(([key, entry]) => {
				const recencyScore = (now - entry.lastAccessed) / 1000;
				const frequencyScore = entry.accessCount * 10;
				const evictionScore = frequencyScore - recencyScore / 60;
				return { key, score: evictionScore };
			});

			scoredEntries.sort((a, b) => a.score - b.score);

			const minToRemove =
				this.queryCache.size > this.MAX_CACHE_SIZE
					? Math.max(1, Math.floor(this.MAX_CACHE_SIZE * 0.2))
					: 0;
			let removed = 0;

			for (const item of scoredEntries) {
				if (
					removed >= minToRemove &&
					this.queryCache.size <= this.MAX_CACHE_SIZE &&
					this.queryCacheBytes <= MAX_QUERY_CACHE_BYTES
				) {
					break;
				}
				this.deleteQueryCacheEntry(item.key);
				removed++;
			}

			if (removed > 0) {
				console.log(`Evicted ${removed} cache entries (LFU/memory cap)`);
			}
		}
	}

	// Add cache entry to index with reverse index and total index entry cap
	private addToCacheIndex(cacheKey: string, filters: NostrFilter[]): void {
		let reverseSet = this.queryCacheReverseIndex.get(cacheKey);
		if (!reverseSet) {
			reverseSet = new Set<string>();
			this.queryCacheReverseIndex.set(cacheKey, reverseSet);
		}

		const addKey = (indexKey: string) => {
			let set = this.queryCacheIndex.get(indexKey);
			if (!set) {
				if (this.queryCacheIndex.size >= MAX_QUERY_CACHE_INDEX_ENTRIES) {
					return;
				}
				set = new Set<string>();
				this.queryCacheIndex.set(indexKey, set);
			}
			set.add(cacheKey);
			reverseSet!.add(indexKey);
		};

		for (const filter of filters) {
			if (filter.kinds) {
				for (const kind of filter.kinds) {
					addKey(`kind:${kind}`);
				}
			}
			if (filter.authors) {
				for (const author of filter.authors) {
					addKey(`author:${author}`);
				}
			}
			for (const [key, values] of getTagFilterEntries(filter)) {
				const tagName = key.substring(1);
				for (const value of values) {
					addKey(`tag:${tagName}:${value}`);
				}
			}
		}
	}

	// O(k) removal using reverse index
	private removeFromCacheIndex(cacheKey: string): void {
		const indexKeys = this.queryCacheReverseIndex.get(cacheKey);
		if (!indexKeys) return;

		for (const indexKey of indexKeys) {
			const cacheKeys = this.queryCacheIndex.get(indexKey);
			if (cacheKeys) {
				cacheKeys.delete(cacheKey);
				if (cacheKeys.size === 0) {
					this.queryCacheIndex.delete(indexKey);
				}
			}
		}
		this.queryCacheReverseIndex.delete(cacheKey);
	}

	private invalidateRelevantCaches(event: NostrEvent): void {
		// Advance write epoch so in-flight queries from before this write cannot repopulate stale entries
		this.cacheWriteEpoch++;

		const keysToInvalidate = new Set<string>();

		const kindKey = `kind:${event.kind}`;
		const kindSet = this.queryCacheIndex.get(kindKey);
		if (kindSet) {
			for (const cacheKey of kindSet) {
				keysToInvalidate.add(cacheKey);
			}
		}

		const authorKey = `author:${event.pubkey}`;
		const authorSet = this.queryCacheIndex.get(authorKey);
		if (authorSet) {
			for (const cacheKey of authorSet) {
				keysToInvalidate.add(cacheKey);
			}
		}

		for (const tag of event.tags) {
			if (tag.length >= 2) {
				const tagKey = `tag:${tag[0]}:${tag[1]}`;
				const tagSet = this.queryCacheIndex.get(tagKey);
				if (tagSet) {
					for (const cacheKey of tagSet) {
						keysToInvalidate.add(cacheKey);
					}
				}
			}
		}

		for (const key of keysToInvalidate) {
			this.deleteQueryCacheEntry(key);
		}

		if (keysToInvalidate.size > 0) {
			console.log(
				`Invalidated ${keysToInvalidate.size} local cache entries for event ${event.id} (kind:${event.kind}, author:${event.pubkey.substring(0, 8)}...)`,
			);
		}
	}

	// Restore session after hibernation while verifying local & durable subscription quotas
	private async getOrRestoreSession(
		ws: WebSocket,
		attachment: SessionAttachment,
		sendAuthChallenge = true,
	): Promise<WebSocketSession | null> {
		let session = this.sessions.get(attachment.sessionId);
		if (session) return session;

		if (attachment.doName && this.doName === 'unknown') {
			this.doName = attachment.doName;
		}

		const loadedSubscriptions = await this.loadSubscriptions(attachment.sessionId);
		const validSubscriptions = new Map<string, NostrFilter[]>();

		session = {
			id: attachment.sessionId,
			webSocket: ws,
			subscriptions: validSubscriptions,
			pubkeyRateLimiter: new RateLimiter(PUBKEY_RATE_LIMIT.rate, PUBKEY_RATE_LIMIT.capacity),
			reqRateLimiter: new RateLimiter(REQ_RATE_LIMIT.rate, REQ_RATE_LIMIT.capacity),
			preAuthRateLimiter: new RateLimiter(PREAUTH_RATE_LIMIT.rate, PREAUTH_RATE_LIMIT.capacity),
			bookmark: attachment.bookmark,
			host: attachment.host,
			relayUrl: attachment.relayUrl,
			connectedAt: attachment.connectedAt ?? Date.now(),
			clientKey: attachment.clientKey,
			authFailures: 0,
			challenge:
				AUTH_REQUIRED && !attachment.authenticatedPubkey ? this.generateAuthChallenge() : undefined,
			authenticatedPubkey: attachment.authenticatedPubkey,
		};
		this.sessions.set(attachment.sessionId, session);

		if (attachment.authenticatedPubkey && loadedSubscriptions.size > 0) {
			const candidateIds: string[] = [];
			const candidateFilters = new Map<string, { filters: NostrFilter[]; bytes: number }>();
			let dirty = false;

			for (const [subId, filters] of loadedSubscriptions) {
				const sanitized = sanitizeReadFilters(filters, attachment.authenticatedPubkey);
				if (!sanitized.allowed) {
					this.sendClosed(ws, subId, `blocked: ${sanitized.reason}`);
					dirty = true;
					continue;
				}
				candidateIds.push(subId);
				candidateFilters.set(subId, {
					filters: sanitized.filters,
					bytes: sanitized.serializedBytes,
				});
			}

			let durableValidIds = new Set<string>();
			if (candidateIds.length > 0) {
				const renewal = await this.applyDurableQuotaResponse({
					action: 'renew-session',
					principal: attachment.authenticatedPubkey,
					sessionId: attachment.sessionId,
					subscriptionIds: candidateIds,
					...(attachment.clientKey ? { clientKey: attachment.clientKey } : {}),
				});
				if (renewal.allowed) {
					durableValidIds = new Set(renewal.validSubscriptionIds ?? []);
				}
			}

			for (const subId of candidateIds) {
				const entry = candidateFilters.get(subId)!;
				const durablyAllowed = durableValidIds.has(subId);
				const withinMemoryCap =
					this.aggregateSubscriptionBytes + entry.bytes <= MAX_AGGREGATE_SUBSCRIPTION_BYTES;
				const locallyReserved =
					durablyAllowed &&
					withinMemoryCap &&
					this.principalQuotas.reserveSubscription(
						attachment.authenticatedPubkey,
						attachment.sessionId,
						subId,
					);

				if (locallyReserved) {
					validSubscriptions.set(subId, entry.filters);
					this.setSubscriptionByteSize(attachment.sessionId, subId, entry.bytes);
				} else {
					if (durablyAllowed) {
						await this.applyDurableQuota({
							action: 'release-subscription',
							principal: attachment.authenticatedPubkey,
							sessionId: attachment.sessionId,
							subscriptionId: subId,
						});
					}
					this.sendClosed(ws, subId, 'rate-limited: subscription quota exceeded');
					dirty = true;
				}
			}

			if (dirty) {
				if (validSubscriptions.size === 0) {
					await this.deleteSubscriptions(attachment.sessionId);
				} else {
					await this.saveSubscriptions(attachment.sessionId, validSubscriptions);
				}
			}
		}

		if (sendAuthChallenge && AUTH_REQUIRED && session.challenge) {
			this.sendAuth(ws, session.challenge);
		}

		return session;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		// Extract and set DO name from URL if provided
		const urlDoName = url.searchParams.get('doName');
		if (
			urlDoName &&
			urlDoName !== 'unknown' &&
			RelayWebSocket.ALLOWED_ENDPOINTS.includes(urlDoName)
		) {
			this.doName = urlDoName;
		}

		// DO-to-DO broadcast endpoint
		if (url.pathname === '/do-broadcast') {
			return await this.handleDOBroadcast(request);
		}

		// Internal payment revocation / cache invalidation endpoint
		if (url.pathname === '/invalidate-payment') {
			return await this.handlePaymentInvalidation(request);
		}

		// Handle WebSocket upgrade
		const upgradeHeader = request.headers.get('Upgrade');
		if (!upgradeHeader || upgradeHeader !== 'websocket') {
			return new Response('Expected Upgrade: websocket', { status: 426 });
		}

		// Extract region info and DO name
		this.region = url.searchParams.get('region') || this.region || 'unknown';
		const colo = url.searchParams.get('colo') || 'default';

		console.log(
			`WebSocket connection to DO: ${this.doName} (region: ${this.region}, colo: ${colo})`,
		);

		// Create session data and reserve a global unauthenticated connection lease.
		const sessionId = crypto.randomUUID();
		const host = request.headers.get('host') || url.host;
		const relayUrl = normalizeAuthRelayUrl(
			`${url.protocol === 'http:' ? 'ws:' : 'wss:'}//${host}${url.pathname}`,
		);
		if (!relayUrl) return new Response('Invalid relay URL', { status: 400 });
		const clientKey = request.headers.get('cf-connecting-ip')?.trim() || undefined;
		if (
			!(await this.applyDurableQuota({
				action: 'reserve-preauth',
				sessionId,
				...(clientKey ? { clientKey } : {}),
			}))
		) {
			return new Response('Connection quota exceeded', { status: 429 });
		}

		const webSocketPair = new WebSocketPair();
		const [client, server] = Object.values(webSocketPair);
		const connectedAt = Date.now();

		// Create session object with NIP-42 auth state
		const session: WebSocketSession = {
			id: sessionId,
			webSocket: server,
			subscriptions: new Map(),
			pubkeyRateLimiter: new RateLimiter(PUBKEY_RATE_LIMIT.rate, PUBKEY_RATE_LIMIT.capacity),
			reqRateLimiter: new RateLimiter(REQ_RATE_LIMIT.rate, REQ_RATE_LIMIT.capacity),
			preAuthRateLimiter: new RateLimiter(PREAUTH_RATE_LIMIT.rate, PREAUTH_RATE_LIMIT.capacity),
			bookmark: 'first-unconstrained',
			host,
			relayUrl,
			connectedAt,
			clientKey,
			authFailures: 0,
			challenge: AUTH_REQUIRED ? this.generateAuthChallenge() : undefined,
		};
		this.sessions.set(sessionId, session);

		// Serialize minimal attachment to the WebSocket
		const attachment: SessionAttachment = {
			sessionId,
			bookmark: session.bookmark,
			host,
			relayUrl,
			doName: this.doName,
			connectedAt,
			...(clientKey ? { clientKey } : {}),
		};
		server.serializeAttachment(attachment);

		// Use hibernatable WebSocket accept
		this.state.acceptWebSocket(server);

		// NIP-42: Send AUTH challenge immediately if required
		if (AUTH_REQUIRED && session.challenge) {
			this.sendAuth(server, session.challenge);
		}

		// Update activity time and schedule alarm aligned with pre-auth lease TTL
		this.lastActivityTime = connectedAt;
		await this.scheduleAlarmIfNeeded(AUTH_REQUIRED ? MAX_PREAUTH_HANDSHAKE_MS : this.IDLE_TIMEOUT);

		console.log(`New WebSocket session: ${sessionId} on DO ${this.doName}`);

		return new Response(null, {
			status: 101,
			webSocket: client,
		});
	}

	private async handlePaymentInvalidation(request: Request): Promise<Response> {
		try {
			const body = (await request.json()) as { pubkey?: unknown };
			if (typeof body.pubkey !== 'string' || !body.pubkey) {
				return new Response(JSON.stringify({ success: false }), { status: 400 });
			}
			const pubkey = body.pubkey;
			this.paymentCache.delete(pubkey);

			for (const ws of this.state.getWebSockets()) {
				const attachment = ws.deserializeAttachment() as SessionAttachment | null;
				if (attachment?.authenticatedPubkey === pubkey) {
					await this.forceCloseSession(ws, attachment, 1008, 'Payment revoked');
				}
			}
			return new Response(JSON.stringify({ success: true }));
		} catch (error) {
			console.error('Error invalidating payment status:', error);
			return new Response(JSON.stringify({ success: false }), { status: 500 });
		}
	}

	// WebSocket Hibernation API handler methods
	async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
		this.lastActivityTime = Date.now();

		const attachment = ws.deserializeAttachment() as SessionAttachment | null;
		if (!attachment) {
			console.error('No session attachment found');
			ws.close(1011, 'Session not found');
			return;
		}

		// Immediately enforce pre-auth handshake timeout before processing any frame
		if (
			AUTH_REQUIRED &&
			!attachment.authenticatedPubkey &&
			attachment.connectedAt !== undefined &&
			Date.now() - attachment.connectedAt >= MAX_PREAUTH_HANDSHAKE_MS
		) {
			await this.forceCloseSession(ws, attachment, 1008, 'Authentication timeout');
			return;
		}

		await this.enqueueSessionOp(attachment.sessionId, async () => {
			const session = await this.getOrRestoreSession(ws, attachment, true);
			if (!session || session.closed) return;

			if (
				AUTH_REQUIRED &&
				!session.authenticatedPubkey &&
				Date.now() - session.connectedAt >= MAX_PREAUTH_HANDSHAKE_MS
			) {
				await this.forceCloseSessionUnlocked(ws, attachment, 1008, 'Authentication timeout');
				return;
			}

			try {
				const byteLength =
					typeof message === 'string'
						? TEXT_ENCODER.encode(message).byteLength
						: message.byteLength;
				if (!validateMessageByteLength(byteLength)) {
					this.sendError(ws, `Message exceeds maximum length of ${MAX_MESSAGE_LENGTH} bytes`);
					return;
				}

				if (!session.authenticatedPubkey && !session.preAuthRateLimiter.removeToken()) {
					this.sendError(ws, 'rate-limited: too many pre-auth messages');
					session.authFailures++;
					if (session.authFailures >= MAX_AUTH_ATTEMPTS) {
						await this.forceCloseSessionUnlocked(
							ws,
							attachment,
							1008,
							'Too many pre-auth messages',
						);
					}
					return;
				}

				let parsedMessage: unknown;
				if (typeof message === 'string') {
					parsedMessage = JSON.parse(message);
				} else {
					const decoder = new TextDecoder();
					const text = decoder.decode(message);
					parsedMessage = JSON.parse(text);
				}

				await this.handleMessage(session, parsedMessage);

				if (session.closed || this.sessions.get(session.id) !== session) {
					return;
				}

				// Update attachment with latest session state
				const updatedAttachment: SessionAttachment = {
					sessionId: session.id,
					bookmark: session.bookmark,
					host: session.host,
					relayUrl: session.relayUrl,
					doName: this.doName,
					connectedAt: session.connectedAt,
					...(session.clientKey ? { clientKey: session.clientKey } : {}),
					authenticatedPubkey: session.authenticatedPubkey,
					hasPaid: attachment.hasPaid,
				};
				ws.serializeAttachment(updatedAttachment);
			} catch (error) {
				console.error('Error handling message:', error);
				if (error instanceof SyntaxError) {
					this.sendError(ws, 'Invalid JSON format');
				} else {
					this.sendError(ws, 'Failed to process message');
				}
			}
		});
	}

	async webSocketClose(
		ws: WebSocket,
		_code: number,
		_reason: string,
		_wasClean: boolean,
	): Promise<void> {
		const attachment = ws.deserializeAttachment() as SessionAttachment | null;
		if (!attachment) return;

		const existing = this.sessions.get(attachment.sessionId);
		if (existing) existing.closed = true;

		await this.enqueueSessionOp(attachment.sessionId, async () => {
			console.log(`WebSocket closed: ${attachment.sessionId} on DO ${this.doName}`);
			const session = this.sessions.get(attachment.sessionId);
			const authenticatedPubkey = session?.authenticatedPubkey ?? attachment.authenticatedPubkey;
			if (session) session.closed = true;
			this.sessions.delete(attachment.sessionId);
			this.releaseSessionByteSizes(attachment.sessionId);
			this.principalQuotas.releaseSession(attachment.sessionId);
			await this.applyDurableQuota({
				action: authenticatedPubkey ? 'release-session' : 'release-preauth',
				...(authenticatedPubkey ? { principal: authenticatedPubkey } : {}),
				sessionId: attachment.sessionId,
			});

			// Clean up stored subscriptions
			await this.deleteSubscriptions(attachment.sessionId);

			// Only delete alarm if no active WebSockets AND no orphaned subs:* remain
			const activeWebSockets = this.state.getWebSockets();
			if (activeWebSockets.length === 0) {
				const hasMoreOrphans = await this.cleanupOrphanedSubscriptions(2);
				if (!hasMoreOrphans) {
					await this.state.storage.deleteAlarm();
					console.log(`Deleted alarm for DO ${this.doName} - no active connections remaining`);
				} else {
					await this.scheduleAlarmIfNeeded(MAX_PREAUTH_HANDSHAKE_MS);
				}
			}
		});
	}

	async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		const attachment = ws.deserializeAttachment() as SessionAttachment | null;
		if (!attachment) return;

		const existing = this.sessions.get(attachment.sessionId);
		if (existing) existing.closed = true;

		await this.enqueueSessionOp(attachment.sessionId, async () => {
			console.error(`WebSocket error for session ${attachment.sessionId}:`, error);
			const session = this.sessions.get(attachment.sessionId);
			const authenticatedPubkey = session?.authenticatedPubkey ?? attachment.authenticatedPubkey;
			if (session) session.closed = true;
			this.sessions.delete(attachment.sessionId);
			this.releaseSessionByteSizes(attachment.sessionId);
			this.principalQuotas.releaseSession(attachment.sessionId);
			await this.applyDurableQuota({
				action: authenticatedPubkey ? 'release-session' : 'release-preauth',
				...(authenticatedPubkey ? { principal: authenticatedPubkey } : {}),
				sessionId: attachment.sessionId,
			});
			await this.deleteSubscriptions(attachment.sessionId);
		});
	}

	private async handleDOBroadcast(request: Request): Promise<Response> {
		try {
			const data: DOBroadcastRequest = await request.json();
			const { event, sourceDoId } = data;

			// Prevent duplicate processing
			if (this.processedEvents.has(event.id)) {
				return new Response(JSON.stringify({ success: true, duplicate: true }));
			}

			// O(1) bounded FIFO insertion
			this.markEventProcessed(event.id);

			// Invalidate local query caches on remote DOs so rotations/tombstones take effect immediately
			this.invalidateRelevantCaches(event);

			console.log(`DO ${this.doName} received event ${event.id} from ${sourceDoId}`);

			// Broadcast to local sessions
			await this.broadcastToLocalSessions(event);

			return new Response(JSON.stringify({ success: true }));
		} catch (error) {
			console.error('Error handling DO broadcast:', error);
			return new Response(
				JSON.stringify({ success: false, error: 'internal event processing failed' }),
				{
					status: 500,
					headers: { 'Content-Type': 'application/json' },
				},
			);
		}
	}

	private async handleMessage(session: WebSocketSession, message: unknown): Promise<void> {
		if (!Array.isArray(message)) {
			this.sendError(session.webSocket, 'Invalid message format: expected JSON array');
			return;
		}

		const [type, ...args] = message;

		try {
			switch (type) {
				case 'EVENT':
					await this.handleEvent(session, args[0]);
					break;
				case 'REQ':
					await this.handleReq(session, message);
					break;
				case 'CLOSE':
					await this.handleCloseSubscription(session, args[0]);
					break;
				case 'AUTH':
					await this.handleAuth(session, args[0]);
					break;
				default:
					this.sendError(session.webSocket, `Unknown message type: ${type}`);
			}
		} catch (error) {
			console.error(`Error handling ${type} message:`, error);
			this.sendError(session.webSocket, `Failed to process ${type} message`);
		}
	}

	private async handleEvent(session: WebSocketSession, event: unknown): Promise<void> {
		let eventId = '';
		try {
			if (!isNostrEvent(event)) {
				this.sendOK(session.webSocket, '', false, 'invalid: malformed event');
				return;
			}
			eventId = event.id;

			// NIP-42: Reject kind 22242 events - they are for authentication only, not publishing
			if (event.kind === 22242) {
				this.sendOK(
					session.webSocket,
					event.id,
					false,
					'invalid: kind 22242 events are for authentication only',
				);
				return;
			}

			// Check allowed event kinds BEFORE rate-limit exemptions and signature verification
			if (!isEventKindAllowed(event.kind)) {
				console.error(`Event denied. Event kind ${event.kind} is not allowed.`);
				this.sendOK(
					session.webSocket,
					event.id,
					false,
					`blocked: event kind ${event.kind} not allowed`,
				);
				return;
			}

			const writeAuthorization = authorizeEventWrite(event, session.authenticatedPubkey);
			if (!writeAuthorization.allowed) {
				const prefix = session.authenticatedPubkey ? 'invalid' : 'auth-required';
				this.sendOK(session.webSocket, event.id, false, `${prefix}: ${writeAuthorization.reason}`);
				return;
			}
			const accountPrincipal = writeAuthorization.principal;

			// Enforce pubkey allowlist/blocklist unconditionally against accountPrincipal (including kind 1059)
			if (!this.checkPubkeyAllowed(accountPrincipal)) {
				console.error(`Event denied. Principal ${accountPrincipal} is not allowed.`);
				this.sendOK(session.webSocket, event.id, false, 'blocked: pubkey not allowed');
				return;
			}

			// Cheap policy checks before rate limits / signature verification
			if (containsBlockedContent(event)) {
				console.error('Event denied. Content contains blocked phrases.');
				this.sendOK(
					session.webSocket,
					event.id,
					false,
					'blocked: content contains blocked phrases',
				);
				return;
			}

			for (const tag of event.tags) {
				if (!isTagAllowed(tag[0])) {
					console.error(`Event denied. Tag '${tag[0]}' is not allowed.`);
					this.sendOK(session.webSocket, event.id, false, `blocked: tag '${tag[0]}' not allowed`);
					return;
				}
			}

			// Rate limiting (both per-principal and per-IP; only allowed kinds reach here)
			if (!excludedRateLimitKinds.has(event.kind)) {
				const locallyAllowed = this.principalQuotas.consumePublish(accountPrincipal);
				const durablyAllowed =
					locallyAllowed &&
					(await this.applyDurableQuota({
						action: 'consume-publish',
						principal: accountPrincipal,
						...(session.clientKey ? { clientKey: session.clientKey } : {}),
					}));
				if (!durablyAllowed) {
					console.log(`Rate limit exceeded for pubkey ${accountPrincipal}`);
					this.sendOK(session.webSocket, event.id, false, 'rate-limited: slow down there chief');
					return;
				}
			}

			// Verify signature
			const isValidSignature = await this.verifySignature(event);
			if (!isValidSignature) {
				console.error(`Signature verification failed for event ${event.id}`);
				this.sendOK(session.webSocket, event.id, false, 'invalid: signature verification failed');
				return;
			}

			// Check if pay to relay is enabled
			if (this.payToRelayEnabled) {
				let hasPaid = await this.getCachedPaymentStatus(accountPrincipal);

				if (hasPaid === null) {
					hasPaid = await hasPaidForRelay(accountPrincipal, this.env, true);
					this.setCachedPaymentStatus(accountPrincipal, hasPaid);
				}

				if (!hasPaid) {
					const protocol = 'https:';
					const relayUrl = `${protocol}//${session.host}`;
					console.error(`Event denied. Pubkey ${accountPrincipal} has not paid for relay access.`);
					this.sendOK(
						session.webSocket,
						event.id,
						false,
						`blocked: payment required. Visit ${relayUrl} to pay for relay access.`,
					);
					return;
				}
			}

			// Process the event (save to database, enforcing NIP-05 and storage caps)
			const result = await this.runProcessEvent(event, accountPrincipal);

			// Update session bookmark for read-after-write consistency
			if (result.bookmark) {
				session.bookmark = result.bookmark;
			}

			if (result.success) {
				this.sendOK(session.webSocket, event.id, true, result.message);

				// O(1) bounded FIFO insertion
				this.markEventProcessed(event.id);

				// Invalidate relevant query caches and bump write epoch
				this.invalidateRelevantCaches(event);

				// Broadcast to all (local + remote)
				console.log(`DO ${this.doName} broadcasting event ${event.id}`);
				await this.broadcastEvent(event);
			} else {
				this.sendOK(session.webSocket, event.id, false, result.message);
			}
		} catch (error: unknown) {
			console.error('Error handling event:', error);
			this.sendOK(session.webSocket, eventId, false, 'error: internal event processing failed');
		}
	}

	private async handleReq(session: WebSocketSession, message: unknown[]): Promise<void> {
		const [_, subscriptionId, ...rawFilters] = message;

		if (
			!subscriptionId ||
			typeof subscriptionId !== 'string' ||
			subscriptionId === '' ||
			subscriptionId.length > 64
		) {
			this.sendError(
				session.webSocket,
				'Invalid subscription ID: must be non-empty string of max 64 chars',
			);
			return;
		}

		if (AUTH_REQUIRED && !session.authenticatedPubkey) {
			this.sendClosed(
				session.webSocket,
				subscriptionId,
				'auth-required: authentication required to subscribe',
			);
			return;
		}

		// Strictly validate, allowlist, bound, and reconstruct sanitized filter objects
		const sanitizedResult = sanitizeReadFilters(rawFilters, session.authenticatedPubkey);
		if (!sanitizedResult.allowed) {
			this.sendClosed(session.webSocket, subscriptionId, `blocked: ${sanitizedResult.reason}`);
			return;
		}

		const { principal, filters: sanitizedFilters, serializedBytes } = sanitizedResult;

		// Enforce pubkey allowlist/blocklist on reads
		if (!this.checkPubkeyAllowed(principal)) {
			this.sendClosed(session.webSocket, subscriptionId, 'blocked: pubkey not allowed');
			return;
		}

		// Enforce allowed kinds (defense in depth)
		for (const filter of sanitizedFilters) {
			if (filter.kinds) {
				const blockedKinds = filter.kinds.filter((kind) => !isEventKindAllowed(kind));
				if (blockedKinds.length > 0) {
					this.sendClosed(
						session.webSocket,
						subscriptionId,
						`blocked: kinds ${blockedKinds.join(', ')} not allowed`,
					);
					return;
				}
			}
		}

		// Enforce aggregate subscription memory cap across DO before reserving quotas
		const previousByteSize =
			this.subscriptionByteSizes.get(this.subscriptionByteKey(session.id, subscriptionId)) ?? 0;
		const projectedAggregateBytes =
			this.aggregateSubscriptionBytes - previousByteSize + serializedBytes;
		if (projectedAggregateBytes > MAX_AGGREGATE_SUBSCRIPTION_BYTES) {
			this.sendClosed(
				session.webSocket,
				subscriptionId,
				'rate-limited: relay subscription memory limit exceeded',
			);
			return;
		}

		// Enforce per-principal and per-IP REQ rate limits
		const locallyAllowed = this.principalQuotas.consumeRequest(principal);
		const durablyAllowed =
			locallyAllowed &&
			(await this.applyDurableQuota({
				action: 'consume-request',
				principal,
				...(session.clientKey ? { clientKey: session.clientKey } : {}),
			}));
		if (!durablyAllowed) {
			console.error(`REQ rate limit exceeded for principal ${principal}`);
			this.sendClosed(session.webSocket, subscriptionId, 'rate-limited: slow down there chief');
			return;
		}

		// Enforce NIP-05 policy on reads when enabled
		if (this.nip05Enabled) {
			const isValidNip05 = await this.checkNip05Valid(principal);
			if (!isValidNip05) {
				this.sendClosed(session.webSocket, subscriptionId, 'blocked: NIP-05 validation failed');
				return;
			}
		}

		if (this.payToRelayEnabled) {
			let hasPaid = await this.getCachedPaymentStatus(principal);
			if (hasPaid === null) {
				hasPaid = await hasPaidForRelay(principal, this.env, true);
				this.setCachedPaymentStatus(principal, hasPaid);
			}
			if (!hasPaid) {
				this.sendClosed(session.webSocket, subscriptionId, 'blocked: payment required');
				return;
			}
		}

		// Re-check session liveness after awaits
		if (session.closed || this.sessions.get(session.id) !== session) {
			return;
		}

		const hadExisting = session.subscriptions.has(subscriptionId);
		const reservedLocally = this.principalQuotas.reserveSubscription(
			principal,
			session.id,
			subscriptionId,
		);
		const reservedDurably =
			reservedLocally &&
			(await this.applyDurableQuota({
				action: 'reserve-subscription',
				principal,
				sessionId: session.id,
				subscriptionId,
			}));

		if (!reservedDurably) {
			// Only release local quota if this was a brand-new subscription; keep existing active slot intact
			if (reservedLocally && !hadExisting) {
				this.principalQuotas.releaseSubscription(principal, session.id, subscriptionId);
			}
			this.sendClosed(
				session.webSocket,
				subscriptionId,
				'rate-limited: subscription quota exceeded',
			);
			return;
		}

		// Re-check session liveness after durable quota await so closed sockets never strand subs:*
		if (session.closed || this.sessions.get(session.id) !== session) {
			if (!hadExisting) {
				this.principalQuotas.releaseSubscription(principal, session.id, subscriptionId);
				await this.applyDurableQuota({
					action: 'release-subscription',
					principal,
					sessionId: session.id,
					subscriptionId,
				});
			}
			return;
		}

		// Persist to storage BEFORE committing in-memory session.subscriptions; roll back on error
		const nextSubscriptions = new Map(session.subscriptions);
		nextSubscriptions.set(subscriptionId, sanitizedFilters);
		try {
			await this.saveSubscriptions(session.id, nextSubscriptions);
		} catch (error) {
			console.error(`Failed to persist subscription ${subscriptionId}:`, error);
			if (!hadExisting) {
				this.principalQuotas.releaseSubscription(principal, session.id, subscriptionId);
				await this.applyDurableQuota({
					action: 'release-subscription',
					principal,
					sessionId: session.id,
					subscriptionId,
				});
			}
			this.sendClosed(session.webSocket, subscriptionId, 'error: failed to persist subscription');
			return;
		}

		// Re-check liveness after storage write
		if (session.closed || this.sessions.get(session.id) !== session) {
			await this.deleteSubscriptions(session.id);
			if (!hadExisting) {
				this.principalQuotas.releaseSubscription(principal, session.id, subscriptionId);
				await this.applyDurableQuota({
					action: 'release-subscription',
					principal,
					sessionId: session.id,
					subscriptionId,
				});
			}
			return;
		}

		// Commit sanitized filters to in-memory session
		session.subscriptions.set(subscriptionId, sanitizedFilters);
		this.setSubscriptionByteSize(session.id, subscriptionId, serializedBytes);

		console.log(
			`New subscription ${subscriptionId} for session ${session.id} on DO ${this.doName}`,
		);

		try {
			const result = await this.getCachedOrQuery(sanitizedFilters, session.bookmark);

			if (session.closed || this.sessions.get(session.id) !== session) {
				return;
			}

			if (result.bookmark) {
				session.bookmark = result.bookmark;
			}

			for (const event of result.events) {
				this.sendEvent(session.webSocket, subscriptionId, event);
			}

			this.sendEOSE(session.webSocket, subscriptionId);
		} catch (error: unknown) {
			console.error(`Error processing REQ for subscription ${subscriptionId}:`, error);
			this.sendClosed(
				session.webSocket,
				subscriptionId,
				'error: could not connect to the database',
			);
		}
	}

	private async handleCloseSubscription(
		session: WebSocketSession,
		subscriptionId: unknown,
	): Promise<void> {
		if (typeof subscriptionId !== 'string' || !subscriptionId) {
			this.sendError(session.webSocket, 'Invalid subscription ID for CLOSE');
			return;
		}

		const deleted = session.subscriptions.delete(subscriptionId);
		if (deleted) {
			this.deleteSubscriptionByteSize(session.id, subscriptionId);
			if (session.authenticatedPubkey) {
				this.principalQuotas.releaseSubscription(
					session.authenticatedPubkey,
					session.id,
					subscriptionId,
				);
				await this.applyDurableQuota({
					action: 'release-subscription',
					principal: session.authenticatedPubkey,
					sessionId: session.id,
					subscriptionId,
				});
			}
			// Save updated subscriptions to storage (deletes key when empty)
			await this.saveSubscriptions(session.id, session.subscriptions);

			console.log(
				`Closed subscription ${subscriptionId} for session ${session.id} on DO ${this.doName}`,
			);
			this.sendClosed(session.webSocket, subscriptionId, 'Subscription closed');
		} else {
			this.sendClosed(session.webSocket, subscriptionId, 'Subscription not found');
		}
	}

	private async recordAuthFailure(
		session: WebSocketSession,
		eventId: string,
		reason: string,
	): Promise<void> {
		session.authFailures += 1;
		this.sendOK(session.webSocket, eventId, false, reason);
		if (session.authFailures >= MAX_AUTH_ATTEMPTS) {
			const attachment = session.webSocket.deserializeAttachment() as SessionAttachment | null;
			if (attachment) {
				await this.forceCloseSessionUnlocked(
					session.webSocket,
					attachment,
					1008,
					'Too many failed authentication attempts',
				);
			} else {
				session.closed = true;
				this.sessions.delete(session.id);
				try {
					session.webSocket.close(1008, 'Too many failed authentication attempts');
				} catch {
					// Already closed
				}
			}
		}
	}

	// NIP-42: Handle AUTH message from client
	private async handleAuth(session: WebSocketSession, authEvent: unknown): Promise<void> {
		let eventId = '';
		try {
			// Rate limit AUTH frames (including replays by already-authenticated sockets)
			if (session.authenticatedPubkey && !session.preAuthRateLimiter.removeToken()) {
				await this.recordAuthFailure(session, '', 'rate-limited: too many auth attempts');
				return;
			}

			if (!isNostrEvent(authEvent)) {
				await this.recordAuthFailure(session, '', 'invalid: malformed auth event');
				return;
			}
			eventId = authEvent.id;

			// Cheap checks BEFORE expensive SHA-256 / pure-JS Schnorr verification
			if (authEvent.kind !== 22242) {
				await this.recordAuthFailure(
					session,
					authEvent.id,
					'invalid: auth event must be kind 22242',
				);
				return;
			}

			const limits = validateEventLimits(authEvent);
			if (!limits.allowed) {
				await this.recordAuthFailure(session, authEvent.id, `invalid: ${limits.reason}`);
				return;
			}
			if (
				TEXT_ENCODER.encode(authEvent.content).byteLength > MAX_AUTH_CONTENT_BYTES ||
				authEvent.tags.length > MAX_AUTH_EVENT_TAGS
			) {
				await this.recordAuthFailure(session, authEvent.id, 'invalid: auth event exceeds limits');
				return;
			}

			// Verify challenge exists before signature check (also blocks replay after authentication)
			if (!session.challenge) {
				await this.recordAuthFailure(session, authEvent.id, 'invalid: no challenge was issued');
				return;
			}

			if (session.authenticatedPubkey && session.authenticatedPubkey !== authEvent.pubkey) {
				await this.recordAuthFailure(session, authEvent.id, 'invalid: principal is already bound');
				return;
			}

			// Check created_at is within timeout of current time
			const now = Math.floor(Date.now() / 1000);
			const timeDiff = Math.abs(now - authEvent.created_at);
			const timeoutSeconds = AUTH_TIMEOUT_MS / 1000;
			if (timeDiff > timeoutSeconds) {
				await this.recordAuthFailure(
					session,
					authEvent.id,
					'invalid: auth event created_at is too far from current time',
				);
				return;
			}

			const challengeTags = authEvent.tags.filter((tag) => tag[0] === 'challenge');
			const challengeTag = challengeTags[0];
			if (challengeTags.length !== 1 || !challengeTag?.[1]) {
				await this.recordAuthFailure(session, authEvent.id, 'invalid: missing challenge tag');
				return;
			}

			if (challengeTag[1] !== session.challenge) {
				await this.recordAuthFailure(session, authEvent.id, 'invalid: challenge mismatch');
				return;
			}

			const relayTags = authEvent.tags.filter((tag) => tag[0] === 'relay');
			const relayTag = relayTags[0];
			if (relayTags.length !== 1 || !relayTag?.[1]) {
				await this.recordAuthFailure(session, authEvent.id, 'invalid: missing relay tag');
				return;
			}

			const authRelayUrl = normalizeAuthRelayUrl(relayTag[1]);
			if (!authRelayUrl || authRelayUrl !== session.relayUrl) {
				await this.recordAuthFailure(
					session,
					authEvent.id,
					`invalid: relay URL mismatch (expected ${session.relayUrl})`,
				);
				return;
			}

			// Enforce pubkey allowlist/blocklist BEFORE expensive Schnorr verification
			if (!this.checkPubkeyAllowed(authEvent.pubkey)) {
				await this.recordAuthFailure(session, authEvent.id, 'blocked: pubkey not allowed');
				return;
			}

			// Verify signature only after all cheap checks pass
			const isValidSignature = await this.verifySignature(authEvent);
			if (!isValidSignature) {
				await this.recordAuthFailure(
					session,
					authEvent.id,
					'invalid: signature verification failed',
				);
				return;
			}

			// Check payment status on AUTH (primary D1 read, no stale cache bypass)
			if (this.payToRelayEnabled) {
				const hasPaid = await hasPaidForRelay(authEvent.pubkey, this.env, true);
				this.setCachedPaymentStatus(authEvent.pubkey, hasPaid);
				if (!hasPaid) {
					await this.recordAuthFailure(session, authEvent.id, 'blocked: payment required');
					return;
				}
			}

			// Enforce NIP-05 validation on AUTH when enabled
			if (this.nip05Enabled) {
				const isValidNip05 = await this.checkNip05Valid(authEvent.pubkey);
				if (!isValidNip05) {
					await this.recordAuthFailure(session, authEvent.id, 'blocked: NIP-05 validation failed');
					return;
				}
			}

			// Reserve per-IP & global authenticated connection quota (atomically releases preauth)
			const reservedAuth = await this.applyDurableQuota({
				action: 'reserve-auth-session',
				sessionId: session.id,
				...(session.clientKey ? { clientKey: session.clientKey } : {}),
			});
			if (!reservedAuth) {
				await this.recordAuthFailure(
					session,
					authEvent.id,
					'rate-limited: connection quota exceeded',
				);
				const attachment = session.webSocket.deserializeAttachment() as SessionAttachment | null;
				if (attachment && !session.closed) {
					await this.forceCloseSessionUnlocked(
						session.webSocket,
						attachment,
						1008,
						'Connection quota exceeded',
					);
				}
				return;
			}

			if (session.closed || this.sessions.get(session.id) !== session) {
				await this.applyDurableQuota({
					action: 'release-auth-session',
					sessionId: session.id,
				});
				return;
			}

			session.authenticatedPubkey = authEvent.pubkey;
			session.challenge = undefined;
			session.authFailures = 0;

			this.sendOK(session.webSocket, authEvent.id, true, '');
		} catch (error: unknown) {
			console.error('Error handling AUTH:', error);
			await this.recordAuthFailure(
				session,
				eventId,
				'error: internal authentication processing failed',
			);
		}
	}

	private async broadcastEvent(event: NostrEvent): Promise<void> {
		await this.broadcastToLocalSessions(event);
		await this.broadcastToOtherDOs(event);
	}

	private async broadcastToLocalSessions(event: NostrEvent): Promise<void> {
		let broadcastCount = 0;
		const activeWebSockets = this.state.getWebSockets();

		// Pre-extract recipient p-tags so we skip non-matching sessions before loading or matching filters
		const giftWrapRecipient =
			event.kind === REDSHIFT_GIFT_WRAP_KIND ? getRedshiftRecipient(event) : null;
		const eventRecipients = new Set<string>();
		for (const tag of event.tags) {
			if (tag[0] === 'p' && tag[1]) {
				eventRecipients.add(tag[1]);
			}
		}

		const checkedPayment = new Map<string, boolean>();

		for (const ws of activeWebSockets) {
			const attachment = ws.deserializeAttachment() as SessionAttachment | null;
			if (!attachment || !attachment.authenticatedPubkey) continue;

			const principal = attachment.authenticatedPubkey;

			// Fast recipient pre-filter: skip sockets whose authenticated pubkey does not match the event's p tag
			if (event.kind === REDSHIFT_GIFT_WRAP_KIND) {
				if (!giftWrapRecipient || giftWrapRecipient !== principal) continue;
			} else if (eventRecipients.size > 0 && !eventRecipients.has(principal)) {
				continue;
			}

			if (!this.checkPubkeyAllowed(principal)) {
				await this.forceCloseSession(ws, attachment, 1008, 'Pubkey not allowed');
				continue;
			}

			if (this.payToRelayEnabled) {
				let hasPaid = checkedPayment.get(principal);
				if (hasPaid === undefined) {
					const cached = await this.getCachedPaymentStatus(principal);
					hasPaid = cached !== null ? cached : await hasPaidForRelay(principal, this.env, true);
					this.setCachedPaymentStatus(principal, hasPaid);
					checkedPayment.set(principal, hasPaid);
				}
				if (!hasPaid) {
					await this.forceCloseSession(ws, attachment, 1008, 'Payment required');
					continue;
				}
			}

			const session = await this.getOrRestoreSession(ws, attachment, false);
			if (!session || session.closed) continue;

			for (const [subscriptionId, filters] of session.subscriptions) {
				if (
					authorizeReadFilters(filters, session.authenticatedPubkey).allowed &&
					this.matchesFilters(event, filters)
				) {
					try {
						this.sendEvent(ws, subscriptionId, event);
						broadcastCount++;
					} catch (error) {
						console.error(`Error broadcasting to subscription ${subscriptionId}:`, error);
					}
				}
			}
		}

		if (broadcastCount > 0) {
			console.log(
				`Event ${event.id} broadcast to ${broadcastCount} local subscriptions on DO ${this.doName}`,
			);
		}
	}

	private async broadcastToOtherDOs(event: NostrEvent): Promise<void> {
		const broadcasts: Promise<Response>[] = [];

		for (const endpoint of RelayWebSocket.ALLOWED_ENDPOINTS) {
			if (endpoint === this.doName) continue;
			broadcasts.push(this.sendToSpecificDO(endpoint, event));
		}

		const results = await Promise.allSettled(
			broadcasts.map((p) =>
				Promise.race([
					p,
					new Promise<Response>((_, reject) =>
						setTimeout(() => reject(new Error('Broadcast timeout')), 3000),
					),
				]),
			),
		);

		const successful = results.filter((r) => r.status === 'fulfilled').length;
		console.log(
			`Event ${event.id} broadcast from DO ${this.doName} to ${successful}/${broadcasts.length} remote DOs`,
		);
	}

	private async sendToSpecificDO(doName: string, event: NostrEvent): Promise<Response> {
		try {
			if (!RelayWebSocket.ALLOWED_ENDPOINTS.includes(doName)) {
				throw new Error(`Invalid DO name: ${doName}`);
			}

			const id = this.env.RELAY_WEBSOCKET.idFromName(doName);
			const locationHint = RelayWebSocket.ENDPOINT_HINTS[doName] || 'auto';
			const stub = this.env.RELAY_WEBSOCKET.get(id, { locationHint });

			const url = new URL('https://internal/do-broadcast');
			url.searchParams.set('doName', doName);

			return await stub.fetch(
				new Request(url.toString(), {
					method: 'POST',
					body: JSON.stringify({
						event,
						sourceDoId: this.doId,
					} as DOBroadcastRequest),
				}),
			);
		} catch (error) {
			console.error(`Failed to broadcast to ${doName}:`, error);
			throw error;
		}
	}

	private matchesFilters(event: NostrEvent, filters: NostrFilter[]): boolean {
		return filters.some((filter) => this.matchesFilter(event, filter));
	}

	private matchesFilter(event: NostrEvent, filter: NostrFilter): boolean {
		// Evaluate primary scoped predicates (#p, #t, kinds) first before secondary predicates
		if (filter.kinds && filter.kinds.length > 0 && !filter.kinds.includes(event.kind)) {
			return false;
		}

		if (filter['#p'] && filter['#p'].length > 0) {
			const pValues = event.tags.filter((tag) => tag[0] === 'p').map((tag) => tag[1]);
			if (!filter['#p'].some((v) => pValues.includes(v))) {
				return false;
			}
		}

		if (filter['#t'] && filter['#t'].length > 0) {
			const tValues = event.tags.filter((tag) => tag[0] === 't').map((tag) => tag[1]);
			if (!filter['#t'].some((v) => tValues.includes(v))) {
				return false;
			}
		}

		// Time bounds
		if (filter.since !== undefined && event.created_at < filter.since) {
			return false;
		}
		if (filter.until !== undefined && event.created_at > filter.until) {
			return false;
		}

		// Secondary predicates
		if (filter.ids && filter.ids.length > 0 && !filter.ids.includes(event.id)) {
			return false;
		}

		if (filter.authors && filter.authors.length > 0 && !filter.authors.includes(event.pubkey)) {
			return false;
		}

		// Remaining tag filters (if any)
		for (const [key, values] of getTagFilterEntries(filter)) {
			if (key === '#p' || key === '#t') continue;
			const tagName = key.substring(1);
			const eventTagValues = event.tags.filter((tag) => tag[0] === tagName).map((tag) => tag[1]);
			if (!values.some((v) => eventTagValues.includes(v))) {
				return false;
			}
		}

		return true;
	}

	// NIP-42: Send AUTH challenge to client
	private sendAuth(ws: WebSocket, challenge: string): void {
		try {
			const authMessage = ['AUTH', challenge];
			ws.send(JSON.stringify(authMessage));
		} catch (error) {
			console.error('Error sending AUTH:', error);
		}
	}

	// NIP-42: Generate a cryptographically secure challenge string
	private generateAuthChallenge(): string {
		const array = new Uint8Array(32);
		crypto.getRandomValues(array);
		return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
	}

	private sendOK(ws: WebSocket, eventId: string, status: boolean, message: string): void {
		try {
			const okMessage = ['OK', eventId, status, message || ''];
			ws.send(JSON.stringify(okMessage));
		} catch (error) {
			console.error('Error sending OK:', error);
		}
	}

	private sendError(ws: WebSocket, message: string): void {
		try {
			const noticeMessage = ['NOTICE', message];
			ws.send(JSON.stringify(noticeMessage));
		} catch (error) {
			console.error('Error sending NOTICE:', error);
		}
	}

	private sendEOSE(ws: WebSocket, subscriptionId: string): void {
		try {
			const eoseMessage = ['EOSE', subscriptionId];
			ws.send(JSON.stringify(eoseMessage));
		} catch (error) {
			console.error('Error sending EOSE:', error);
		}
	}

	private sendClosed(ws: WebSocket, subscriptionId: string, message: string): void {
		try {
			const closedMessage = ['CLOSED', subscriptionId, message];
			ws.send(JSON.stringify(closedMessage));
		} catch (error) {
			console.error('Error sending CLOSED:', error);
		}
	}

	private sendEvent(ws: WebSocket, subscriptionId: string, event: NostrEvent): void {
		try {
			const eventMessage = ['EVENT', subscriptionId, event];
			ws.send(JSON.stringify(eventMessage));
		} catch (error) {
			console.error('Error sending EVENT:', error);
		}
	}
}
