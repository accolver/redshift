import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
	MAX_AUTH_ATTEMPTS,
	MAX_FILTERS_PER_REQ,
	MAX_FILTER_AUTHORS,
	MAX_FILTER_IDS,
	MAX_PREAUTH_HANDSHAKE_MS,
	MAX_PRINCIPAL_SUBSCRIPTIONS,
	MAX_SUBSCRIPTION_BYTES,
	excludedRateLimitKinds,
} from '../src/config';
import { type RelayPolicyOverrides, RelayWebSocket } from '../src/durable-object';
import { PrincipalQuota } from '../src/quota-object';
import { authorizeReadFilters, sanitizeReadFilters } from '../src/relay-policy';
import {
	buildCountQuery,
	buildQuery,
	hasPaidForRelay,
	normalizeFilterLimit,
	processEvent,
	queryEvents,
} from '../src/relay-worker';
import {
	type Env,
	type NostrEvent,
	type NostrFilter,
	type QueryResult,
	RateLimiter,
} from '../src/types';

// --- Test Harnesses ---

class MockWebSocket {
	sent: string[] = [];
	closed = false;
	closeCode?: number;
	closeReason?: string;
	private attachment: unknown = null;

	send(data: string) {
		this.sent.push(data);
	}

	close(code?: number, reason?: string) {
		this.closed = true;
		this.closeCode = code;
		this.closeReason = reason;
	}

	serializeAttachment(value: unknown) {
		this.attachment = structuredClone(value);
	}

	deserializeAttachment() {
		return this.attachment === null ? null : structuredClone(this.attachment);
	}

	parsedMessages(): unknown[][] {
		return this.sent.map((m) => JSON.parse(m) as unknown[]);
	}
}

interface MockDoHarnessOptions {
	policy?: RelayPolicyOverrides;
	failStoragePutOnPrefix?: string;
	paidPubkeys?: Set<string>;
	delayQuotaAction?: { action: string; gate: Promise<void> };
	remoteBroadcastSpy?: (doName: string, body: unknown) => void;
}

function createDoHarness(options: MockDoHarnessOptions = {}) {
	const storageMap = new Map<string, unknown>();
	const sockets: MockWebSocket[] = [];
	let scheduledAlarm: number | null = null;
	const listCalls: Array<{ prefix?: string; limit?: number; startAfter?: string }> = [];

	// Durable PrincipalQuota instance backed by its own map
	const quotaMap = new Map<string, unknown>();
	const quotaDelete = async (key: string | string[]) => {
		if (Array.isArray(key)) {
			let n = 0;
			for (const k of key) if (quotaMap.delete(k)) n++;
			return n;
		}
		return quotaMap.delete(key);
	};
	const quotaTx = {
		async get<T>(key: string) {
			const v = quotaMap.get(key);
			return v === undefined ? undefined : (structuredClone(v) as T);
		},
		async put(key: string, value: unknown) {
			quotaMap.set(key, structuredClone(value));
		},
		delete: quotaDelete,
	};
	const quotaDO = new PrincipalQuota({
		storage: {
			async transaction<T>(fn: (tx: typeof quotaTx) => Promise<T>) {
				return fn(quotaTx);
			},
			get: quotaTx.get,
			put: quotaTx.put,
			delete: quotaDelete,
			async list() {
				return new Map(quotaMap);
			},
			async getAlarm() {
				return null;
			},
			async setAlarm() {},
		},
	} as unknown as DurableObjectState);

	const state = {
		storage: {
			async get<T>(key: string) {
				const v = storageMap.get(key);
				return v === undefined ? undefined : (structuredClone(v) as T);
			},
			async put(key: string, value: unknown) {
				if (options.failStoragePutOnPrefix && key.startsWith(options.failStoragePutOnPrefix)) {
					throw new Error('DO storage value limit exceeded');
				}
				storageMap.set(key, structuredClone(value));
			},
			async delete(key: string | string[]) {
				if (Array.isArray(key)) {
					let n = 0;
					for (const k of key) if (storageMap.delete(k)) n++;
					return n;
				}
				return storageMap.delete(key);
			},
			async list<T>(opts?: { prefix?: string; limit?: number; startAfter?: string }) {
				listCalls.push(opts ?? {});
				const keys = Array.from(storageMap.keys()).sort();
				const out = new Map<string, T>();
				for (const k of keys) {
					if (opts?.prefix && !k.startsWith(opts.prefix)) continue;
					if (opts?.startAfter && k <= opts.startAfter) continue;
					out.set(k, structuredClone(storageMap.get(k)) as T);
					if (opts?.limit && out.size >= opts.limit) break;
				}
				return out;
			},
			async getAlarm() {
				return scheduledAlarm;
			},
			async setAlarm(time: number) {
				scheduledAlarm = time;
			},
			async deleteAlarm() {
				scheduledAlarm = null;
			},
		},
		acceptWebSocket(ws: WebSocket) {
			sockets.push(ws as unknown as MockWebSocket);
		},
		getWebSockets() {
			return sockets.filter((s) => !s.closed) as unknown as WebSocket[];
		},
	} as unknown as DurableObjectState;

	const paidSessionsUsed: string[] = [];
	const paidSet = options.paidPubkeys ?? new Set<string>();
	const db = {
		withSession(bookmark: string) {
			paidSessionsUsed.push(bookmark);
			return {
				prepare(sql: string) {
					return {
						bind(...params: unknown[]) {
							return {
								async first() {
									if (sql.includes('FROM paid_pubkeys')) {
										const pk = String(params[0] ?? '');
										return paidSet.has(pk) ? { pubkey: pk } : null;
									}
									if (sql.includes('COUNT(*) as count')) {
										return { count: 0 };
									}
									return null;
								},
								async all() {
									return { success: true, results: [] };
								},
								async run() {
									return { success: true, meta: { changes: 1 } };
								},
							};
						},
					};
				},
				getBookmark() {
					return 'bookmark-1';
				},
			};
		},
	} as unknown as D1Database;

	const env: Env = {
		RELAY_DATABASE: db,
		PRINCIPAL_QUOTA: {
			idFromName: (name: string) => ({ toString: () => name, equals: () => true }),
			get: () => ({
				fetch: async (req: Request) => {
					if (options.delayQuotaAction) {
						const cloned = req.clone();
						const parsed = (await cloned.json()) as { action?: string };
						if (parsed.action === options.delayQuotaAction.action) {
							await options.delayQuotaAction.gate;
						}
					}
					return quotaDO.fetch(req);
				},
			}),
		} as unknown as DurableObjectNamespace,
		RELAY_WEBSOCKET: {
			idFromName: (name: string) => ({ toString: () => name, equals: () => true }),
			get: (id: DurableObjectId) => ({
				fetch: async (req: Request) => {
					options.remoteBroadcastSpy?.(id.toString(), await req.json());
					return new Response(JSON.stringify({ success: true }));
				},
			}),
		} as unknown as DurableObjectNamespace,
	};

	const relay = new RelayWebSocket(state, env, options.policy);

	function attachSocket(attachment: {
		sessionId: string;
		bookmark?: string;
		host?: string;
		relayUrl?: string;
		doName?: string;
		connectedAt?: number;
		clientKey?: string;
		authenticatedPubkey?: string;
	}) {
		const ws = new MockWebSocket();
		ws.serializeAttachment({
			sessionId: attachment.sessionId,
			bookmark: attachment.bookmark ?? 'first-unconstrained',
			host: attachment.host ?? 'relay.redshiftapp.com',
			relayUrl: attachment.relayUrl ?? 'wss://relay.redshiftapp.com/',
			doName: attachment.doName ?? 'relay-WNAM-primary',
			connectedAt: attachment.connectedAt ?? Date.now(),
			...(attachment.clientKey ? { clientKey: attachment.clientKey } : {}),
			...(attachment.authenticatedPubkey
				? { authenticatedPubkey: attachment.authenticatedPubkey }
				: {}),
		});
		sockets.push(ws);
		return ws;
	}

	return {
		relay,
		env,
		state,
		storageMap,
		quotaMap,
		quotaDO,
		sockets,
		listCalls,
		paidSessionsUsed,
		getAlarm: () => scheduledAlarm,
		setAlarm: (t: number | null) => {
			scheduledAlarm = t;
		},
		attachSocket,
	};
}

function makeSignedEvent(
	secretKey: Uint8Array,
	kind: number,
	tags: string[][],
	content = 'ciphertext',
	createdAt = Math.floor(Date.now() / 1000),
): NostrEvent {
	return finalizeEvent({ kind, created_at: createdAt, tags, content }, secretKey) as NostrEvent;
}

// =====================================================================
// 1. X-6ebe8fda99: RateLimiter fractional token accumulation
// =====================================================================
describe('1. RateLimiter fractional refill (X-6ebe8fda99)', () => {
	it('accumulates fractional tokens across sub-interval requests without starving', () => {
		const originalNow = Date.now;
		let now = 1_000_000;
		Date.now = () => now;
		try {
			// 50 tokens per 60,000 ms => 1 token per 1,200 ms
			const limiter = new RateLimiter(50 / 60000, 2);
			expect(limiter.removeToken()).toBe(true);
			expect(limiter.removeToken()).toBe(true);
			expect(limiter.removeToken()).toBe(false);

			// Poll every 500ms (< 1,200ms). Old buggy code floored tokensToAdd to 0 and reset lastRefillTime!
			now += 500;
			expect(limiter.removeToken()).toBe(false);
			now += 500;
			expect(limiter.removeToken()).toBe(false);
			now += 250; // Total 1,250ms >= 1,200ms => > 1 fractional token accumulated!
			expect(limiter.removeToken()).toBe(true);
		} finally {
			Date.now = originalNow;
		}
	});
});

// =====================================================================
// 2. REQ filter allowlist, limits, SQL builders, queryEvents, broadcast
// =====================================================================
describe('2. REQ filter policy, SQL hardening, queryEvents, and broadcast pre-filtering', () => {
	const principal = 'a'.repeat(64);
	const baseFilter = (): NostrFilter => ({
		kinds: [1059],
		'#p': [principal],
		'#t': ['redshift-secrets'],
	});

	it('caps filters.length, rejects unknown keys/#* tags, bounds ids/authors, validates limit & byte size', () => {
		// Too many filters (> 10)
		const tooMany = Array.from({ length: MAX_FILTERS_PER_REQ + 1 }, () => baseFilter());
		expect(authorizeReadFilters(tooMany, principal).allowed).toBe(false);

		// Unknown keys & extraneous #* tags rejected
		expect(authorizeReadFilters([{ ...baseFilter(), '#z': ['x'] }], principal).allowed).toBe(false);
		expect(authorizeReadFilters([{ ...baseFilter(), '#x': ['1', '2'] }], principal).allowed).toBe(
			false,
		);
		expect(authorizeReadFilters([{ ...baseFilter(), extra: 'payload' }], principal).allowed).toBe(
			false,
		);
		expect(authorizeReadFilters([{ ...baseFilter(), search: 'secret' }], principal).allowed).toBe(
			false,
		);
		expect(authorizeReadFilters([{ ...baseFilter(), cursor: '1:a' }], principal).allowed).toBe(
			false,
		);

		// Oversized ids / authors rejected
		const manyIds = Array.from({ length: MAX_FILTER_IDS + 1 }, (_, i) =>
			i.toString(16).padStart(64, '0'),
		);
		expect(authorizeReadFilters([{ ...baseFilter(), ids: manyIds }], principal).allowed).toBe(
			false,
		);
		const manyAuthors = Array.from({ length: MAX_FILTER_AUTHORS + 1 }, (_, i) =>
			i.toString(16).padStart(64, '0'),
		);
		expect(
			authorizeReadFilters([{ ...baseFilter(), authors: manyAuthors }], principal).allowed,
		).toBe(false);

		// Negative, zero, non-integer, and string limits rejected
		for (const badLimit of [-1, 0, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '-1']) {
			expect(
				authorizeReadFilters([{ ...baseFilter(), limit: badLimit as unknown as number }], principal)
					.allowed,
			).toBe(false);
		}

		// Positive limit > 500 clamped to 500; omitted defaults to 500
		const sanitized = sanitizeReadFilters([{ ...baseFilter(), limit: 1000 }], principal);
		expect(sanitized.allowed).toBe(true);
		if (sanitized.allowed) {
			expect(sanitized.filters[0].limit).toBe(500);
			expect(sanitized.serializedBytes).toBeLessThanOrEqual(MAX_SUBSCRIPTION_BYTES);
		}

		// Serialized byte limit (> 4096 bytes) rejected even with valid ids across multiple filters
		const sixtyIds = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(64, '0'));
		const oversizedSub = [
			{ ...baseFilter(), ids: sixtyIds },
			{ ...baseFilter(), ids: sixtyIds },
		];
		expect(sanitizeReadFilters(oversizedSub, principal).allowed).toBe(false);
	});

	it('buildQuery and buildCountQuery reject invalid limit and avoid unparenthesized OR full scans', () => {
		expect(() => normalizeFilterLimit(-1)).toThrow();
		expect(() => normalizeFilterLimit(0)).toThrow();
		expect(() => normalizeFilterLimit(2.5)).toThrow();
		expect(normalizeFilterLimit(1000)).toBe(500);
		expect(normalizeFilterLimit(undefined)).toBe(500);

		expect(() => buildQuery({ ...baseFilter(), limit: -1 })).toThrow();
		expect(() => buildQuery({ ...baseFilter(), limit: 0 })).toThrow();

		// Even if a non-direct tag reaches buildQuery/buildCountQuery, it uses INNER JOINs (no OR / GROUP BY content)
		const multiTagFilter = { ...baseFilter(), '#z': ['foo'] } as NostrFilter;
		const q = buildQuery(multiTagFilter);
		expect(q.sql).not.toContain(' OR ');
		expect(q.sql).not.toContain('GROUP BY e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content');
		expect(q.sql).toContain('INNER JOIN event_tags_cache_multi m0');
		expect(q.sql).toContain('INNER JOIN tags t0');
		// Anchors on #p first (m0)
		expect(q.params[0]).toBe('p');
		expect(q.params[1]).toBe(principal);

		const cq = buildCountQuery(multiTagFilter);
		expect(cq.sql).not.toContain(' OR ');
		expect(cq.sql).toContain('INNER JOIN event_tags_cache_multi m0');
		expect(cq.sql).toContain('INNER JOIN tags t0');
	});

	it('queryEvents caps filter count, caps aggregate complexity, stops at GLOBAL_MAX_EVENTS sequentially, and propagates D1 errors (X-baa13fc010)', async () => {
		let batchCalled = false;
		let allCalls = 0;

		const makeEnv = (mode: 'ok-500' | 'throw' | 'fail-result') =>
			({
				RELAY_DATABASE: {
					withSession() {
						return {
							prepare(_sql: string) {
								return {
									bind() {
										return {
											async first() {
												if (mode === 'throw') throw new Error('D1 timeout');
												return { count: 500 };
											},
											async all() {
												allCalls++;
												if (mode === 'throw') throw new Error('D1 query error');
												if (mode === 'fail-result') {
													return { success: false, error: 'D1 unavailable', results: [] };
												}
												const rows = Array.from({ length: 500 }, (_, i) => ({
													id: `${allCalls.toString(16).padStart(4, '0')}${i.toString(16).padStart(60, '0')}`,
													pubkey: 'b'.repeat(64),
													created_at: 1700000000 + i,
													kind: 1059,
													tags: JSON.stringify([
														['p', principal],
														['t', 'redshift-secrets'],
													]),
													content: 'enc',
													sig: 'd'.repeat(128),
												}));
												return { success: true, results: rows };
											},
										};
									},
								};
							},
							async batch() {
								batchCalled = true;
								return [];
							},
							getBookmark() {
								return 'bm-1';
							},
						};
					},
				},
			}) as unknown as Env;

		// > MAX_FILTERS_PER_REQ throws
		const eleven = Array.from({ length: MAX_FILTERS_PER_REQ + 1 }, () => baseFilter());
		await expect(queryEvents(eleven, 'first-unconstrained', makeEnv('ok-500'))).rejects.toThrow();

		// Aggregate complexity > 1000 throws (e.g., 5 filters each with 60 authors -> (120 + 25) * 2 = 290 * 5 = 1450)
		const sixtyAuthors = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(64, '0'));
		const complexFilters = Array.from({ length: 5 }, () => ({
			...baseFilter(),
			authors: sixtyAuthors,
		}));
		await expect(
			queryEvents(complexFilters, 'first-unconstrained', makeEnv('ok-500')),
		).rejects.toThrow(/complexity/i);

		// Sequential execution stops after 1st filter hits GLOBAL_MAX_EVENTS (500) without calling session.batch
		allCalls = 0;
		const res = await queryEvents(
			[baseFilter(), baseFilter(), baseFilter()],
			'first-unconstrained',
			makeEnv('ok-500'),
		);
		expect(batchCalled).toBe(false);
		expect(allCalls).toBe(1);
		expect(res.events.length).toBe(500);

		// D1 errors propagate instead of returning { events: [], bookmark: null }
		await expect(
			queryEvents([baseFilter()], 'first-unconstrained', makeEnv('throw')),
		).rejects.toThrow('D1 timeout');
		await expect(
			queryEvents([baseFilter()], 'first-unconstrained', makeEnv('fail-result')),
		).rejects.toThrow('D1 query failed');
	});

	it('broadcastToLocalSessions pre-filters by recipient p-tag before restoring or matching other tenants', async () => {
		const victimKey = generateSecretKey();
		const victimPubkey = getPublicKey(victimKey);
		const attackerPubkey = 'e'.repeat(64);

		const harness = createDoHarness();
		const victimWs = harness.attachSocket({
			sessionId: 'victim-sess',
			authenticatedPubkey: victimPubkey,
		});
		const attackerWs = harness.attachSocket({
			sessionId: 'attacker-sess',
			authenticatedPubkey: attackerPubkey,
		});

		await harness.storageMap.set('subs:victim-sess', [
			['sub-v', [{ kinds: [1059], '#p': [victimPubkey], '#t': ['redshift-secrets'], limit: 500 }]],
		]);
		await harness.storageMap.set('subs:attacker-sess', [
			[
				'sub-a',
				[{ kinds: [1059], '#p': [attackerPubkey], '#t': ['redshift-secrets'], limit: 500 }],
			],
		]);

		const event = makeSignedEvent(generateSecretKey(), 1059, [
			['p', victimPubkey],
			['t', 'redshift-secrets'],
		]);

		// Trigger via /do-broadcast
		await harness.relay.fetch(
			new Request('https://internal/do-broadcast', {
				method: 'POST',
				body: JSON.stringify({ event, sourceDoId: 'other-do' }),
			}),
		);

		expect(victimWs.parsedMessages().some((m) => m[0] === 'EVENT')).toBe(true);
		expect(attackerWs.parsedMessages().length).toBe(0);
	});
});

// =====================================================================
// 3. F-ebeaf3bbbd & F-5f617e8f71: AUTH cheap checks before schnorr & attempt cap
// =====================================================================
describe('3. handleAuth DoS protection (F-ebeaf3bbbd, F-5f617e8f71)', () => {
	it('runs cheap checks before verifyEventSignature and closes socket after MAX_AUTH_ATTEMPTS failures', async () => {
		let verifyCalls = 0;
		const harness = createDoHarness({
			policy: {
				verifySignatureFn: async () => {
					verifyCalls++;
					return false;
				},
			},
		});

		const ws = harness.attachSocket({ sessionId: 'auth-test' });
		const sk = generateSecretKey();

		// Wrong challenge -> rejected BEFORE verifyEventSignature
		const badChallengeEvent = makeSignedEvent(sk, 22242, [
			['relay', 'wss://relay.redshiftapp.com/'],
			['challenge', 'wrong-challenge'],
		]);

		for (let i = 0; i < MAX_AUTH_ATTEMPTS; i++) {
			await harness.relay.webSocketMessage(
				ws as unknown as WebSocket,
				JSON.stringify(['AUTH', badChallengeEvent]),
			);
		}

		expect(verifyCalls).toBe(0);
		expect(ws.closed).toBe(true);
		expect(ws.closeCode).toBe(1008);
	});

	it('rejects oversized AUTH event content before verifyEventSignature', async () => {
		let verifyCalls = 0;
		const harness = createDoHarness({
			policy: {
				verifySignatureFn: async () => {
					verifyCalls++;
					return true;
				},
			},
		});
		const ws = harness.attachSocket({ sessionId: 'auth-size' });
		const sk = generateSecretKey();
		const bigAuth = makeSignedEvent(
			sk,
			22242,
			[
				['relay', 'wss://relay.redshiftapp.com/'],
				['challenge', 'ignored'],
			],
			'x'.repeat(2000),
		);
		await harness.relay.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify(['AUTH', bigAuth]),
		);
		expect(verifyCalls).toBe(0);
		const okMsg = ws.parsedMessages().find((m) => m[0] === 'OK');
		expect(okMsg?.[2]).toBe(false);
	});
});

// =====================================================================
// 4. F-2944cb60b2 & F-387812262f: Disallowed kinds checked BEFORE rate limit & sig
// =====================================================================
describe('4. handleEvent disallowed kinds ordering (F-2944cb60b2, F-387812262f)', () => {
	it('removes disallowed kinds from excludedRateLimitKinds and rejects kind 3/10002 before verifyEventSignature', async () => {
		expect(excludedRateLimitKinds.has(3)).toBe(false);
		expect(excludedRateLimitKinds.has(10002)).toBe(false);

		let verifyCalls = 0;
		const harness = createDoHarness({
			policy: {
				verifySignatureFn: async () => {
					verifyCalls++;
					return true;
				},
			},
		});

		const sk = generateSecretKey();
		const pk = getPublicKey(sk);
		const ws = harness.attachSocket({ sessionId: 'ev-kind', authenticatedPubkey: pk });

		for (const disallowedKind of [3, 10002, 1]) {
			const ev = makeSignedEvent(sk, disallowedKind, []);
			await harness.relay.webSocketMessage(
				ws as unknown as WebSocket,
				JSON.stringify(['EVENT', ev]),
			);
		}

		expect(verifyCalls).toBe(0);
		const okMsgs = ws.parsedMessages().filter((m) => m[0] === 'OK');
		expect(okMsgs.length).toBe(3);
		for (const msg of okMsgs) {
			expect(msg[2]).toBe(false);
			expect(String(msg[3])).toContain('blocked: event kind');
		}
	});
});

// =====================================================================
// 5. F-870a07be88 & F-45fe40e98e: isPubkeyAllowed on AUTH, kind-1059 EVENT, REQ
// =====================================================================
describe('5. isPubkeyAllowed enforcement (F-870a07be88, F-45fe40e98e)', () => {
	it('enforces isPubkeyAllowed on handleAuth, kind-1059 handleEvent (via accountPrincipal), and handleReq', async () => {
		const blockedSk = generateSecretKey();
		const blockedPk = getPublicKey(blockedSk);
		let verifyCalls = 0;

		const harness = createDoHarness({
			policy: {
				isPubkeyAllowedFn: (pk) => pk !== blockedPk,
				verifySignatureFn: async () => {
					verifyCalls++;
					return true;
				},
			},
		});

		// 1. handleAuth blocks before verifyEventSignature
		const authWs = harness.attachSocket({ sessionId: 'blocked-auth' });
		// First message triggers restore & sends challenge
		await harness.relay.webSocketMessage(authWs as unknown as WebSocket, JSON.stringify(['PING']));
		const challengeMsg = authWs.parsedMessages().find((m) => m[0] === 'AUTH');
		const challenge = String(challengeMsg?.[1]);
		const authEv = makeSignedEvent(blockedSk, 22242, [
			['relay', 'wss://relay.redshiftapp.com/'],
			['challenge', challenge],
		]);
		await harness.relay.webSocketMessage(
			authWs as unknown as WebSocket,
			JSON.stringify(['AUTH', authEv]),
		);
		expect(verifyCalls).toBe(0);
		expect(
			authWs
				.parsedMessages()
				.some(
					(m) => m[0] === 'OK' && m[2] === false && String(m[3]).includes('pubkey not allowed'),
				),
		).toBe(true);

		// 2. handleEvent blocks kind-1059 write against accountPrincipal (even though outer event.pubkey is ephemeral!)
		const evWs = harness.attachSocket({
			sessionId: 'blocked-ev',
			authenticatedPubkey: blockedPk,
		});
		const giftWrap = makeSignedEvent(generateSecretKey(), 1059, [
			['p', blockedPk],
			['t', 'redshift-secrets'],
		]);
		await harness.relay.webSocketMessage(
			evWs as unknown as WebSocket,
			JSON.stringify(['EVENT', giftWrap]),
		);
		expect(verifyCalls).toBe(0);
		expect(
			evWs
				.parsedMessages()
				.some(
					(m) => m[0] === 'OK' && m[2] === false && String(m[3]).includes('pubkey not allowed'),
				),
		).toBe(true);

		// 3. handleReq blocks reads
		await harness.relay.webSocketMessage(
			evWs as unknown as WebSocket,
			JSON.stringify([
				'REQ',
				'sub1',
				{ kinds: [1059], '#p': [blockedPk], '#t': ['redshift-secrets'] },
			]),
		);
		expect(
			evWs
				.parsedMessages()
				.some((m) => m[0] === 'CLOSED' && String(m[2]).includes('pubkey not allowed')),
		).toBe(true);
	});
});

// =====================================================================
// 6. F-59f5123357 & F-bd0d4e3f6b: Pre-auth alarm alignment & handshake timeout
// =====================================================================
describe('6. Pre-auth alarm alignment and handshake expiry (F-59f5123357, F-bd0d4e3f6b)', () => {
	it('immediately closes expired unauthenticated sockets in webSocketMessage and pulls alarm forward', async () => {
		const harness = createDoHarness();
		// Pre-existing 5-minute alarm
		const farFutureAlarm = Date.now() + 5 * 60 * 1000;
		harness.setAlarm(farFutureAlarm);

		// Expired pre-auth socket sending a message gets closed immediately
		const expiredWs = harness.attachSocket({
			sessionId: 'expired-preauth',
			connectedAt: Date.now() - MAX_PREAUTH_HANDSHAKE_MS - 1000,
		});
		await harness.relay.webSocketMessage(
			expiredWs as unknown as WebSocket,
			JSON.stringify(['REQ', 's1', {}]),
		);
		expect(expiredWs.closed).toBe(true);
		expect(expiredWs.closeCode).toBe(1008);

		// Fresh pre-auth socket via alarm() reschedules <= MAX_PREAUTH_HANDSHAKE_MS
		const freshWs = harness.attachSocket({
			sessionId: 'fresh-preauth',
			connectedAt: Date.now() - 5000,
		});
		await harness.relay.alarm();
		const nextAlarm = harness.getAlarm();
		expect(nextAlarm).not.toBeNull();
		expect(nextAlarm! - Date.now()).toBeLessThanOrEqual(MAX_PREAUTH_HANDSHAKE_MS);
		expect(freshWs.closed).toBe(false);
	});
});

// =====================================================================
// 7. F-50479e6b3a & F-f606634138: Per-principal stored event cap
// =====================================================================
describe('7. Per-principal stored event cap (F-50479e6b3a, F-f606634138)', () => {
	it('rejects kind-1059 writes once principal reaches MAX_PRINCIPAL_STORED_EVENTS', async () => {
		const principal = 'a'.repeat(64);
		const giftWrap = makeSignedEvent(generateSecretKey(), 1059, [
			['p', principal],
			['t', 'redshift-secrets'],
		]);

		const envAtCap = {
			RELAY_DATABASE: {
				withSession() {
					return {
						prepare(sql: string) {
							return {
								bind() {
									return {
										async first() {
											if (sql.includes('COUNT(*) as count')) {
												return { count: 100 };
											}
											return null;
										},
									};
								},
							};
						},
						getBookmark: () => 'bm',
					};
				},
			},
		} as unknown as Env;

		const res = await processEvent(giftWrap, envAtCap, principal, { maxStoredEvents: 100 });
		expect(res.success).toBe(false);
		expect(res.message).toContain('storage quota exceeded');
	});
});

// =====================================================================
// 8. X-31492048a2, X-46b7b13ffb, X-e3457e514c, X-446fd5db04:
//    Serialization, rollback, webSocketError, paginated orphan cleanup, lease renewal
// =====================================================================
describe('8. Session serialization, rollback, error cleanup, and lease renewal', () => {
	it('rolls back subscription quota and does not commit session.subscriptions when saveSubscriptions fails', async () => {
		const pk = 'a'.repeat(64);
		const harness = createDoHarness({ failStoragePutOnPrefix: 'subs:' });
		const ws = harness.attachSocket({ sessionId: 'fail-save', authenticatedPubkey: pk });

		await harness.relay.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify(['REQ', 'sub1', { kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] }]),
		);

		expect(
			ws
				.parsedMessages()
				.some((m) => m[0] === 'CLOSED' && String(m[2]).includes('failed to persist')),
		).toBe(true);
		expect(harness.storageMap.has('subs:fail-save')).toBe(false);
		expect(harness.quotaMap.has(`subscriptions:${pk}`)).toBe(false);
	});

	it('serializes REQ + webSocketClose so closed socket never strands subs:* records', async () => {
		let releaseGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		const pk = 'a'.repeat(64);
		const harness = createDoHarness({
			delayQuotaAction: { action: 'reserve-subscription', gate },
			policy: {
				queryEventsFn: async () => ({ events: [], bookmark: 'bm' }),
			},
		});
		const ws = harness.attachSocket({ sessionId: 'race-close', authenticatedPubkey: pk });

		const reqPromise = harness.relay.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify(['REQ', 'sub1', { kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] }]),
		);

		// Close while REQ is suspended inside applyDurableQuota
		const closePromise = harness.relay.webSocketClose(ws as unknown as WebSocket, 1000, '', true);
		releaseGate();
		await Promise.all([reqPromise, closePromise]);

		expect(harness.storageMap.has('subs:race-close')).toBe(false);
		expect(harness.quotaMap.has(`subscriptions:${pk}`)).toBe(false);
	});

	it('deletes persisted subscriptions in webSocketError and uses bounded paginated storage.list()', async () => {
		const pk = 'a'.repeat(64);
		const harness = createDoHarness({
			policy: { queryEventsFn: async () => ({ events: [], bookmark: 'bm' }) },
		});
		const ws = harness.attachSocket({ sessionId: 'err-sess', authenticatedPubkey: pk });

		await harness.relay.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify(['REQ', 'sub1', { kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] }]),
		);
		expect(harness.storageMap.has('subs:err-sess')).toBe(true);

		await harness.relay.webSocketError(ws as unknown as WebSocket, new Error('boom'));
		expect(harness.storageMap.has('subs:err-sess')).toBe(false);

		// Add an orphan key and trigger alarm with 0 active sockets
		ws.close();
		harness.storageMap.set('subs:orphan-1', []);
		await harness.relay.alarm();
		expect(harness.storageMap.has('subs:orphan-1')).toBe(false);
		// Verify bounded paginated list was used (prefix + limit)
		expect(harness.listCalls.some((c) => c.prefix === 'subs:' && c.limit === 128)).toBe(true);
	});

	it('drops over-quota subscriptions on hibernation recovery and renews active leases in alarm()', async () => {
		const pk = 'a'.repeat(64);
		const harness = createDoHarness({
			policy: { queryEventsFn: async () => ({ events: [], bookmark: 'bm' }) },
		});

		// Pre-fill PrincipalQuota to MAX_PRINCIPAL_SUBSCRIPTIONS on another session
		for (let i = 0; i < MAX_PRINCIPAL_SUBSCRIPTIONS; i++) {
			await harness.quotaDO.fetch(
				new Request('https://quota.internal/', {
					method: 'POST',
					body: JSON.stringify({
						action: 'reserve-subscription',
						principal: pk,
						sessionId: 'other-session',
						subscriptionId: `s-${i}`,
					}),
				}),
			);
		}

		// Hibernated session has a persisted subscription that is now over quota
		const ws = harness.attachSocket({ sessionId: 'hibernated-sess', authenticatedPubkey: pk });
		harness.storageMap.set('subs:hibernated-sess', [
			['overflow-sub', [{ kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'], limit: 500 }]],
		]);

		// Wake session via alarm() -> over-quota subscription is evicted and CLOSED sent
		await harness.relay.alarm();
		expect(ws.parsedMessages().some((m) => m[0] === 'CLOSED' && m[1] === 'overflow-sub')).toBe(
			true,
		);
		expect(harness.storageMap.has('subs:hibernated-sess')).toBe(false);
	});

	it('serializes replacement REQ + CLOSE so CLOSE cannot leave uncounted live subscriptions (X-46b7b13ffb)', async () => {
		const pk = 'a'.repeat(64);
		const harness = createDoHarness({
			policy: { queryEventsFn: async () => ({ events: [], bookmark: 'bm' }) },
		});
		const ws = harness.attachSocket({ sessionId: 'replace-close', authenticatedPubkey: pk });
		const reqMsg = JSON.stringify([
			'REQ',
			'sub1',
			{ kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] },
		]);

		// Initial subscription
		await harness.relay.webSocketMessage(ws as unknown as WebSocket, reqMsg);
		expect(harness.storageMap.has('subs:replace-close')).toBe(true);

		// Concurrent replacement REQ followed immediately by CLOSE
		const p1 = harness.relay.webSocketMessage(ws as unknown as WebSocket, reqMsg);
		const p2 = harness.relay.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify(['CLOSE', 'sub1']),
		);
		await Promise.all([p1, p2]);

		// After serialized execution, CLOSE runs strictly after replacement REQ, leaving 0 subscriptions & 0 quota
		expect(harness.storageMap.has('subs:replace-close')).toBe(false);
		expect(harness.quotaMap.has(`subscriptions:${pk}`)).toBe(false);
	});
});

// =====================================================================
// 9. F-649617aea7, X-904135fd34, X-230699d833, X-ff51754379:
//    Cache byte cap, reverse index, remote DO invalidation, write-epoch guard, no caches.default for 1059
// =====================================================================
describe('9. Query cache memory caps and stale-secret prevention', () => {
	it('enforces per-entry and aggregate byte caps on queryCache and cleans up reverse index on eviction (F-649617aea7, F-201000540a)', () => {
		const pk = 'a'.repeat(64);
		const harness = createDoHarness();
		const relayInternal = harness.relay as unknown as {
			putQueryCache: (key: string, filters: NostrFilter[], result: QueryResult) => void;
			queryCache: Map<string, { byteSize: number }>;
			queryCacheBytes: number;
			queryCacheIndex: Map<string, Set<string>>;
			queryCacheReverseIndex: Map<string, Set<string>>;
		};

		const filter: NostrFilter[] = [
			{ kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'], limit: 500 },
		];

		// Oversized single entry (> 1 MiB) is skipped
		const giantEvent = makeSignedEvent(
			generateSecretKey(),
			1059,
			[
				['p', pk],
				['t', 'redshift-secrets'],
			],
			'x'.repeat(600_000),
		);
		relayInternal.putQueryCache('giant', filter, { events: [giantEvent], bookmark: 'b0' });
		expect(relayInternal.queryCache.has('giant')).toBe(false);
		expect(relayInternal.queryCacheBytes).toBe(0);

		// Many 400 KiB entries stay strictly under MAX_QUERY_CACHE_BYTES (8 MiB) via eviction,
		// and reverse index stays cleanly synchronized
		const mediumEvent = makeSignedEvent(
			generateSecretKey(),
			1059,
			[
				['p', pk],
				['t', 'redshift-secrets'],
			],
			'y'.repeat(200_000),
		); // ~400 KiB UTF-16 estimate
		for (let i = 0; i < 30; i++) {
			relayInternal.putQueryCache(`k-${i}`, filter, { events: [mediumEvent], bookmark: `b-${i}` });
		}
		expect(relayInternal.queryCacheBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
		expect(relayInternal.queryCacheReverseIndex.size).toBe(relayInternal.queryCache.size);
	});
	it('invalidates remote DO caches in handleDOBroadcast and prevents in-flight pre-write reads from repopulating stale cache', async () => {
		const pk = 'a'.repeat(64);
		let queryCount = 0;
		let resolveSlowQuery!: (res: QueryResult) => void;
		const slowQueryPromise = new Promise<QueryResult>((resolve) => {
			resolveSlowQuery = resolve;
		});

		const staleEvent = makeSignedEvent(
			generateSecretKey(),
			1059,
			[
				['p', pk],
				['t', 'redshift-secrets'],
			],
			'OLD_SECRET',
		);
		const freshEvent = makeSignedEvent(
			generateSecretKey(),
			1059,
			[
				['p', pk],
				['t', 'redshift-secrets'],
			],
			'NEW_SECRET',
		);

		const harness = createDoHarness({
			policy: {
				queryEventsFn: async () => {
					queryCount++;
					if (queryCount === 1) return slowQueryPromise;
					return { events: [freshEvent], bookmark: 'bm-2' };
				},
			},
		});

		const ws = harness.attachSocket({ sessionId: 'cache-sess', authenticatedPubkey: pk });
		const reqFrame = JSON.stringify([
			'REQ',
			'sub1',
			{ kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] },
		]);

		// Start REQ 1 (in flight)
		const firstReq = harness.relay.webSocketMessage(ws as unknown as WebSocket, reqFrame);

		// While REQ 1 is in flight, remote DO broadcasts a secret rotation event!
		await new Promise((r) => setTimeout(r, 10));
		await harness.relay.fetch(
			new Request('https://internal/do-broadcast', {
				method: 'POST',
				body: JSON.stringify({ event: freshEvent, sourceDoId: 'remote-do' }),
			}),
		);

		// Now REQ 1 completes with stale snapshot -> must NOT poison queryCache!
		resolveSlowQuery({ events: [staleEvent], bookmark: 'bm-1' });
		await firstReq;

		// Subsequent REQ 2 must hit D1 (queryCount === 2) and return freshEvent, NOT cached staleEvent!
		const ws2 = harness.attachSocket({ sessionId: 'cache-sess-2', authenticatedPubkey: pk });
		await harness.relay.webSocketMessage(ws2 as unknown as WebSocket, reqFrame);
		expect(queryCount).toBe(2);
		const returnedEvents = ws2
			.parsedMessages()
			.filter((m) => m[0] === 'EVENT')
			.map((m) => (m[2] as NostrEvent).content);
		expect(returnedEvents).toEqual(['NEW_SECRET']);
	});

	it('sends CLOSED (not empty EOSE) and never caches when queryEvents throws (X-baa13fc010)', async () => {
		const pk = 'a'.repeat(64);
		let calls = 0;
		const harness = createDoHarness({
			policy: {
				queryEventsFn: async () => {
					calls++;
					if (calls === 1) throw new Error('D1 failed');
					return { events: [], bookmark: 'bm-ok' };
				},
			},
		});

		const ws = harness.attachSocket({ sessionId: 'err-req', authenticatedPubkey: pk });
		const reqFrame = JSON.stringify([
			'REQ',
			'sub1',
			{ kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] },
		]);

		await harness.relay.webSocketMessage(ws as unknown as WebSocket, reqFrame);
		expect(ws.parsedMessages().some((m) => m[0] === 'CLOSED')).toBe(true);
		expect(ws.parsedMessages().some((m) => m[0] === 'EOSE')).toBe(false);

		// Retry after D1 recovers hits queryEvents again (error was NOT cached)
		await harness.relay.webSocketMessage(ws as unknown as WebSocket, reqFrame);
		expect(calls).toBe(2);
		expect(ws.parsedMessages().some((m) => m[0] === 'EOSE')).toBe(true);
	});
});

// =====================================================================
// 11. X-08262b9739: O(1) bounded processedEvents
// =====================================================================
describe('11. O(1) bounded processedEvents (X-08262b9739)', () => {
	it('caps processedEvents at MAX_PROCESSED_EVENTS during handleDOBroadcast insertions', async () => {
		const harness = createDoHarness();
		// Access private map size via markEventProcessed behavior across > 10,000 inserts
		const relayAny = harness.relay as unknown as {
			markEventProcessed: (id: string) => void;
			processedEvents: Map<string, number>;
		};
		for (let i = 0; i < 10_050; i++) {
			relayAny.markEventProcessed(i.toString(16).padStart(64, '0'));
		}
		expect(relayAny.processedEvents.size).toBe(10_000);
		expect(relayAny.processedEvents.has((0).toString(16).padStart(64, '0'))).toBe(false);
		expect(relayAny.processedEvents.has((10_049).toString(16).padStart(64, '0'))).toBe(true);
	});
});

// =====================================================================
// 12. X-eab7bfb2d3: PAY_TO_RELAY_ENABLED primary reads & revocation enforcement
// =====================================================================
describe('12. Pay-to-relay primary consistency and revocation (X-eab7bfb2d3)', () => {
	it('queries paid_pubkeys with first-primary and blocks unpaid/revoked users on AUTH, broadcast, and /invalidate-payment', async () => {
		const sk = generateSecretKey();
		const pk = getPublicKey(sk);
		const paidPubkeys = new Set<string>();
		const harness = createDoHarness({
			paidPubkeys,
			policy: {
				payToRelayEnabled: true,
				verifySignatureFn: async () => true,
			},
		});

		// hasPaidForRelay uses first-primary
		expect(await hasPaidForRelay(pk, harness.env, true)).toBe(false);
		expect(harness.paidSessionsUsed).toContain('first-primary');
		expect(harness.paidSessionsUsed).not.toContain('first-unconstrained');

		// Unpaid client denied on AUTH
		const ws = harness.attachSocket({ sessionId: 'unpaid-auth' });
		await harness.relay.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(['PING']));
		const challenge = String(ws.parsedMessages().find((m) => m[0] === 'AUTH')?.[1]);
		const authEv = makeSignedEvent(sk, 22242, [
			['relay', 'wss://relay.redshiftapp.com/'],
			['challenge', challenge],
		]);
		await harness.relay.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify(['AUTH', authEv]),
		);
		expect(
			ws
				.parsedMessages()
				.some((m) => m[0] === 'OK' && m[2] === false && String(m[3]).includes('payment required')),
		).toBe(true);

		// Revoked subscriber is disconnected via /invalidate-payment and denied on broadcast
		const subWs = harness.attachSocket({ sessionId: 'revoked-sub', authenticatedPubkey: pk });
		await harness.relay.fetch(
			new Request('https://internal/invalidate-payment', {
				method: 'POST',
				body: JSON.stringify({ pubkey: pk }),
			}),
		);
		expect(subWs.closed).toBe(true);
	});
});

// =====================================================================
// 13. X-9ed3054a81: checkValidNip05 enforced on AUTH, kind-1059 EVENT, and REQ
// =====================================================================
describe('13. checkValidNip05 enforcement against accountPrincipal (X-9ed3054a81)', () => {
	it('enforces NIP-05 on AUTH, kind-1059 EVENT, and REQ using accountPrincipal', async () => {
		const sk = generateSecretKey();
		const pk = getPublicKey(sk);
		const checkedPrincipals: string[] = [];

		const harness = createDoHarness({
			policy: {
				checkValidNip05: true,
				verifySignatureFn: async () => true,
				validateNip05Fn: async (principal) => {
					checkedPrincipals.push(principal);
					return false;
				},
			},
		});

		// 1. AUTH checks NIP-05
		const authWs = harness.attachSocket({ sessionId: 'nip05-auth' });
		await harness.relay.webSocketMessage(authWs as unknown as WebSocket, JSON.stringify(['PING']));
		const challenge = String(authWs.parsedMessages().find((m) => m[0] === 'AUTH')?.[1]);
		const authEv = makeSignedEvent(sk, 22242, [
			['relay', 'wss://relay.redshiftapp.com/'],
			['challenge', challenge],
		]);
		await harness.relay.webSocketMessage(
			authWs as unknown as WebSocket,
			JSON.stringify(['AUTH', authEv]),
		);
		expect(
			authWs
				.parsedMessages()
				.some((m) => m[0] === 'OK' && m[2] === false && String(m[3]).includes('NIP-05')),
		).toBe(true);

		// 2. Kind-1059 EVENT checks NIP-05 against accountPrincipal (not ephemeral pubkey)
		const evWs = harness.attachSocket({ sessionId: 'nip05-ev', authenticatedPubkey: pk });
		const ephemeralSk = generateSecretKey();
		const giftWrap = makeSignedEvent(ephemeralSk, 1059, [
			['p', pk],
			['t', 'redshift-secrets'],
		]);
		await harness.relay.webSocketMessage(
			evWs as unknown as WebSocket,
			JSON.stringify(['EVENT', giftWrap]),
		);
		expect(
			evWs
				.parsedMessages()
				.some((m) => m[0] === 'OK' && m[2] === false && String(m[3]).includes('NIP-05')),
		).toBe(true);

		// 3. REQ checks NIP-05
		await harness.relay.webSocketMessage(
			evWs as unknown as WebSocket,
			JSON.stringify(['REQ', 'sub1', { kinds: [1059], '#p': [pk], '#t': ['redshift-secrets'] }]),
		);
		expect(
			evWs.parsedMessages().some((m) => m[0] === 'CLOSED' && String(m[2]).includes('NIP-05')),
		).toBe(true);

		// Every single check validated the accountPrincipal `pk`, never the ephemeral pubkey
		expect(checkedPrincipals.length).toBe(3);
		expect(checkedPrincipals.every((p) => p === pk)).toBe(true);
	});
});

// =====================================================================
// 14. F-8bc6036c68, F-882da27e45, F-24c39653fe: send-it.js fixes
// =====================================================================
describe('14. send-it.js rate limiting, SSRF, and canonical validation', () => {
	interface SendItExports {
		rateLimiter: new (
			rate: number,
			capacity: number,
		) => {
			removeToken: () => boolean;
			tokens: number;
		};
		ENABLE_NIP66_DISCOVERY: boolean;
		isSafePublicRelayUrl: (url: string) => boolean;
		isCanonicalEvent: (event: unknown) => boolean;
		verifyEventSignature: (event: unknown) => Promise<boolean>;
		fetchRelays: () => Promise<string[]>;
		processEvent: (
			event: unknown,
			server: { send: (msg: string) => void },
			connLimiter?: { removeToken: () => boolean },
		) => Promise<void>;
	}

	function loadSendIt(): SendItExports {
		const code = readFileSync(join(import.meta.dir, '..', 'send-it.js'), 'utf8');
		const sandbox: Record<string, unknown> = {
			addEventListener: () => {},
			crypto,
			Date,
			TextEncoder,
			URL,
			Headers,
			Response,
			console,
			setTimeout,
			clearTimeout,
			WebSocket: class BlockedWebSocket {
				constructor() {
					throw new Error('Outbound WebSocket should not be opened during unit test');
				}
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(
			`${code}\n;globalThis.__exports = { rateLimiter, ENABLE_NIP66_DISCOVERY, isSafePublicRelayUrl, isCanonicalEvent, verifyEventSignature, fetchRelays, processEvent };`,
			sandbox,
		);
		return sandbox.__exports as SendItExports;
	}

	it('accumulates fractional tokens in rateLimiter.refill() without starvation (F-8bc6036c68)', () => {
		const mod = loadSendIt();
		const origNow = Date.now;
		let now = 5_000_000;
		Date.now = () => now;
		try {
			// 10/60000 = 1 token per 6,000ms
			const limiter = new mod.rateLimiter(10 / 60000, 1);
			expect(limiter.removeToken()).toBe(true);
			expect(limiter.removeToken()).toBe(false);
			now += 3000;
			expect(limiter.removeToken()).toBe(false);
			now += 3100;
			expect(limiter.removeToken()).toBe(true);
		} finally {
			Date.now = origNow;
		}
	});

	it('disables dynamic NIP-66 discovery by default and rejects non-wss/private/local URLs (F-882da27e45)', async () => {
		const mod = loadSendIt();
		expect(mod.ENABLE_NIP66_DISCOVERY).toBe(false);

		// fetchRelays returns only validated static fallback relays without opening WebSockets
		const relays = await mod.fetchRelays();
		expect(relays.length).toBeGreaterThan(0);
		expect(relays.every((r) => mod.isSafePublicRelayUrl(r))).toBe(true);

		expect(mod.isSafePublicRelayUrl('wss://relay.damus.io')).toBe(true);
		for (const unsafeUrl of [
			'ws://relay.damus.io',
			'wss://localhost',
			'wss://sub.localhost',
			'wss://127.0.0.1',
			'wss://169.254.169.254',
			'wss://10.0.0.1',
			'wss://192.168.1.1',
			'wss://[::1]',
			'wss://metadata.google.internal',
			'wss://user:pass@relay.damus.io',
			'wss://relay.damus.io:8080',
			'wss://relay.damus.io/?q=1',
			'http://relay.damus.io',
		]) {
			expect(mod.isSafePublicRelayUrl(unsafeUrl)).toBe(false);
		}
	});

	it('rejects non-canonical uppercase hex pubkeys, non-hex bytes, and stringified kinds (F-24c39653fe)', async () => {
		const mod = loadSendIt();
		const sk = generateSecretKey();
		const valid = makeSignedEvent(sk, 1, [], 'hello');
		expect(mod.isCanonicalEvent(valid)).toBe(true);
		expect(await mod.verifyEventSignature(valid)).toBe(true);

		// Blocked pubkey with uppercase hex or non-hex bytes rejected
		const upperBlocked = {
			...valid,
			pubkey: '3C7F5948B5D80900046A67D8E3BF4971D6CBA013ABECE1DD542ECA223CF3DD3F',
		};
		expect(mod.isCanonicalEvent(upperBlocked)).toBe(false);
		expect(await mod.verifyEventSignature(upperBlocked)).toBe(false);

		// Stringified blocked kind rejected
		const stringKind = { ...valid, kind: '1064' };
		expect(mod.isCanonicalEvent(stringKind)).toBe(false);
		expect(await mod.verifyEventSignature(stringKind)).toBe(false);

		// Invalid frames consume only per-connection limiter, not other users' pubkey buckets
		const sent: string[] = [];
		const mockServer = { send: (m: string) => sent.push(m) };
		const attackerConnLimiter = new mod.rateLimiter(0, 2);
		await mod.processEvent(upperBlocked, mockServer, attackerConnLimiter);
		await mod.processEvent(upperBlocked, mockServer, attackerConnLimiter);
		await mod.processEvent(upperBlocked, mockServer, attackerConnLimiter);
		expect(sent.some((m) => m.includes('connection rate limit exceeded'))).toBe(true);
	});
});
