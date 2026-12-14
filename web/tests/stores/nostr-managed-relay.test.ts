/**
 * Managed Relay Tests
 *
 * L4: Integration-Contractor - Tests for managed relay integration
 * Tests for checkManagedRelayAccess, getRelaysForUser, syncSecretsToManagedRelay
 */

import { HISTORY_LIMITS, wrapSecrets } from '@redshift/crypto';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Subscription } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock fetch using vi.stubGlobal (hoisted properly by Vitest)
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Use vi.hoisted to set up shared mock state BEFORE vi.mock calls execute
// vi.mock is hoisted to the top of the file, so we need vi.hoisted to run first
const { mockEvents, mockPublish, mockSubscriptions, mockRelaysMap, mockRelayRemove, mockAuthKey } =
	vi.hoisted(() => {
		const mockEvents: NostrEvent[] = [];
		const mockPublish = vi.fn().mockResolvedValue(undefined);
		const mockSubscriptions: Array<{
			relays: string[];
			filters: Array<Record<string, unknown>>;
			next?: (event: NostrEvent) => void;
			unsubscribed?: boolean;
		}> = [];
		const mockRelaysMap = new Map<string, { url: string; close: () => void }>();
		const mockRelayRemove = vi.fn((relay: { url: string; close: () => void }, close = true) => {
			if (close) relay.close();
			mockRelaysMap.delete(relay.url);
		});
		const mockAuthKey: { key: Uint8Array | null; pubkey: string | null } = {
			key: null,
			pubkey: null,
		};
		return {
			mockEvents,
			mockPublish,
			mockSubscriptions,
			mockRelaysMap,
			mockRelayRemove,
			mockAuthKey,
		};
	});

vi.mock('$lib/stores/auth.svelte', () => ({
	getAuthState: () => ({
		isConnected: mockAuthKey.pubkey !== null,
		pubkey: mockAuthKey.pubkey,
		method: mockAuthKey.key ? 'nsec' : 'none',
		error: null,
		profile: null,
	}),
	getPrivateKey: async () => (mockAuthKey.key ? mockAuthKey.key.slice() : null),
	getDecryptFn: () => null,
	signEvent: vi.fn(),
}));

vi.mock('applesauce-core', () => {
	return {
		EventStore: class MockEventStore {
			deletedIds = new Set<string>();
			deletedCoords = new Map<string, number>();
			expirations = new Map<string, number>();
			expirationTimeout: ReturnType<typeof setTimeout> | null = null;
			nextExpirationCheck: number | null = null;
			add(event: NostrEvent) {
				if (!mockEvents.some((existing) => existing.id === event.id)) {
					mockEvents.push(event);
				}
			}
			remove(eventOrId: string | NostrEvent) {
				const targetId = typeof eventOrId === 'string' ? eventOrId : eventOrId.id;
				const idx = mockEvents.findIndex((e) => e.id === targetId);
				if (idx !== -1) {
					mockEvents.splice(idx, 1);
					return true;
				}
				return false;
			}
			database = {
				getByFilters: (filters: { kinds?: number[] }[]) =>
					mockEvents.filter((event) =>
						filters.some((filter) => !filter.kinds || filter.kinds.includes(event.kind)),
					),
			};
			removeByFilters() {
				const removed = mockEvents.length;
				mockEvents.length = 0;
				return removed;
			}
			__clearMockEvents() {
				mockEvents.length = 0;
			}
			__addMockEvent(event: NostrEvent) {
				mockEvents.push(event);
			}
		},
	};
});

vi.mock('applesauce-relay', () => {
	return {
		RelayPool: class MockRelayPool {
			relays = mockRelaysMap;
			remove = mockRelayRemove;
			publish = mockPublish;
			relay = vi.fn((url: string) => {
				const entry = {
					url,
					close: vi.fn(),
					authenticated: false,
					challenge$: { subscribe: vi.fn(() => new Subscription()) },
					authenticate: vi.fn(),
				};
				mockRelaysMap.set(url, entry);
				return entry;
			});
			subscription = vi.fn((relays: string[], filters: Array<Record<string, unknown>>) => {
				for (const url of relays) {
					if (!mockRelaysMap.has(url)) {
						mockRelaysMap.set(url, { url, close: vi.fn() });
					}
				}
				const captured = { relays, filters, unsubscribed: false } as {
					relays: string[];
					filters: Array<Record<string, unknown>>;
					next?: (event: NostrEvent) => void;
					unsubscribed?: boolean;
				};
				mockSubscriptions.push(captured);
				return {
					pipe: vi.fn().mockReturnValue({
						subscribe: vi.fn((observer: { next?: (event: NostrEvent) => void }) => {
							captured.next = observer.next;
							return {
								unsubscribe: vi.fn(() => {
									captured.unsubscribed = true;
								}),
							};
						}),
					}),
				};
			});
		},
		onlyEvents: vi.fn().mockReturnValue((x: unknown) => x),
	};
});

// Mock the rate limiter to not actually wait
vi.mock('$lib/rate-limiter', () => {
	return {
		RateLimiter: class MockRateLimiter {
			waitForSlot = vi.fn().mockResolvedValue(undefined);
			reset = vi.fn();
		},
		isPermanentError: vi.fn().mockReturnValue(false),
		withPublishBackoff: vi.fn().mockImplementation(async (fn: () => Promise<void>) => fn()),
		executeWithQuorum: vi
			.fn()
			.mockImplementation(
				async (
					targets: string[],
					operationId: string,
					operation: (target: string) => Promise<void>,
				) => {
					for (const target of targets) await operation(target);
					return { operationId, required: 1, accepted: targets, failed: [] };
				},
			),
	};
});

// Import after mocks are set up
import {
	DEFAULT_RELAYS,
	MANAGED_RELAY,
	MANAGED_RELAY_API,
	checkManagedRelayAccess,
	clearPaymentCache,
	connectAndSync,
	disconnect,
	eventStore,
	getRelayState,
	getRelaysForUser,
	getRuntimeRelays,
	isRelayIngestionHalted,
	publishEvent,
	resetManagedRelaySync,
	syncSecretsToManagedRelay,
	watchManagedRelayAuthentication,
	withPublishTimeout,
} from '$lib/stores/nostr.svelte';

describe('Managed Relay Integration', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockFetch.mockReset();
		mockPublish.mockReset().mockResolvedValue(undefined);
		mockSubscriptions.length = 0;
		mockRelaysMap.clear();
		mockAuthKey.key = null;
		mockAuthKey.pubkey = null;
		disconnect();
		// Reset internal state
		resetManagedRelaySync();
		clearPaymentCache();
		// Clear mock events
		const store = eventStore as unknown as { __clearMockEvents: () => void };
		store.__clearMockEvents?.();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	describe('publish timeout cleanup', () => {
		it('clears the timeout immediately after a successful publish', async () => {
			vi.useFakeTimers();
			await withPublishTimeout(Promise.resolve('ok'), 'wss://relay.test', 5000);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('rejects and clears the timeout when publication stalls', async () => {
			vi.useFakeTimers();
			const stalled = withPublishTimeout(new Promise<never>(() => {}), 'wss://relay.test', 5000);
			const rejection = expect(stalled).rejects.toThrow('Publish timeout for wss://relay.test');
			await vi.advanceTimersByTimeAsync(5000);
			await rejection;
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	describe('connection synchronization lifecycle', () => {
		it('fails closed before a live relay flood can grow the event store past its bound', () => {
			const pubkey = 'a'.repeat(64);
			connectAndSync(pubkey, ['wss://relay.example']);
			for (let index = 0; index < HISTORY_LIMITS.maxObservedEvents + 50; index++) {
				mockSubscriptions[0]?.next?.({
					id: index.toString(16).padStart(64, '0'),
					pubkey,
					created_at: index,
					kind: 1059,
					tags: [
						['p', pubkey],
						['t', 'redshift-secrets'],
					],
					content: 'ciphertext',
					sig: 'b'.repeat(128),
				});
			}
			expect(getRelayState().status).toBe('error');
			expect(mockEvents).toHaveLength(0);
		});

		it('uses the configured relay set and repeats bounded full filters after a future event', () => {
			const pubkey = 'a'.repeat(64);
			const configuredRelays = ['ws://127.0.0.1:4777'];
			connectAndSync(pubkey, configuredRelays);
			expect(mockSubscriptions[0]?.relays).toEqual(configuredRelays);
			expect(mockSubscriptions[0]?.filters).toHaveLength(3);
			for (const filter of mockSubscriptions[0]?.filters ?? []) {
				expect(filter).not.toHaveProperty('since');
			}

			mockSubscriptions[0]?.next?.({
				id: 'f'.repeat(64),
				pubkey,
				created_at: 4_102_444_800,
				kind: 1059,
				tags: [['p', pubkey]],
				content: 'invalid-future-outer-event',
				sig: '0'.repeat(128),
			});
			connectAndSync(pubkey, configuredRelays);

			expect(mockSubscriptions).toHaveLength(2);
			expect(mockSubscriptions[1]?.filters).toEqual(mockSubscriptions[0]?.filters);
			for (const filter of mockSubscriptions[1]?.filters ?? []) {
				expect(filter).not.toHaveProperty('since');
			}
		});

		it('prevents an old fallback timer from completing a newer connection', async () => {
			vi.useFakeTimers();
			connectAndSync('a'.repeat(64), ['wss://old.example']);
			await vi.advanceTimersByTimeAsync(5_000);
			connectAndSync('b'.repeat(64), ['wss://new.example']);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getRelayState().status).toBe('connecting');
			expect(getRelayState().relays).toEqual(['wss://new.example']);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getRelayState().status).toBe('connected');
		});

		it('disconnect clears the fallback timer without later mutating disconnected state', async () => {
			vi.useFakeTimers();
			connectAndSync('a'.repeat(64), ['wss://relay.example']);
			expect(getRelayState().status).toBe('connecting');
			disconnect();
			expect(getRelayState().status).toBe('disconnected');
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(getRelayState()).toEqual({
				status: 'disconnected',
				connectedCount: 0,
				totalCount: 0,
				relays: [],
				hasManagedAccess: false,
			});
		});

		it('does not allow forged event IDs from a malicious relay to poison cross-relay deduplication (F-e2ee5cb68e)', () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);
			const genuine = wrapSecrets({ API_KEY: 'real' }, sk, 'proj|dev').event as NostrEvent;
			const forged: NostrEvent = {
				...genuine,
				content: 'forged-ciphertext',
				sig: '0'.repeat(128),
			};

			connectAndSync(pubkey, ['wss://malicious.example', 'wss://honest.example']);
			// Malicious relay delivers forged frame with genuine ID first
			mockSubscriptions[0]?.next?.(forged);
			expect(mockEvents).toHaveLength(0);
			// Honest relay delivers authentic signed event with same ID
			mockSubscriptions[1]?.next?.(genuine);
			expect(mockEvents.map((e) => e.id)).toEqual([genuine.id]);
		});

		it('rejects unsolicited kind-5 deletion events and clears deletion state on disconnect (X-1d2f29b233)', () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);
			const attackerSk = generateSecretKey();
			const projectEvent = finalizeEvent(
				{
					kind: 30078,
					created_at: Math.floor(Date.now() / 1000),
					tags: [['d', 'proj-1']],
					content: JSON.stringify({ type: 'project', slug: 'proj-1', displayName: 'Proj' }),
				},
				sk,
			) as NostrEvent;
			const unsolicitedDeletion = finalizeEvent(
				{
					kind: 5,
					created_at: Math.floor(Date.now() / 1000) + 100,
					tags: [
						['a', `30078:${pubkey}:proj-1`],
						['e', projectEvent.id],
					],
					content: 'evil delete',
				},
				attackerSk,
			) as NostrEvent;

			connectAndSync(pubkey, ['wss://relay.example']);
			mockSubscriptions[0]?.next?.(projectEvent);
			mockSubscriptions[0]?.next?.(unsolicitedDeletion);
			expect(mockEvents.map((e) => e.id)).toEqual([projectEvent.id]);

			// Simulate stale deletion state and confirm disconnect() clears it
			const storeInternals = eventStore as unknown as {
				deletedIds: Set<string>;
				deletedCoords: Map<string, number>;
			};
			storeInternals.deletedIds.add('stale-id');
			storeInternals.deletedCoords.set('30078:abc:def', 9999);
			disconnect();
			expect(storeInternals.deletedIds.size).toBe(0);
			expect(storeInternals.deletedCoords.size).toBe(0);
		});

		it('evicts events exclusively from a quarantined relay while preserving healthy relays (X-fb68a4635c)', () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);
			const honestEvent = wrapSecrets({ GOOD: '1' }, sk, 'proj|dev').event as NostrEvent;
			const floodedEvent = wrapSecrets({ SPAM: '1' }, sk, 'proj|dev').event as NostrEvent;

			connectAndSync(pubkey, ['wss://flooded.example', 'wss://honest.example']);
			// Flooded relay sends 1 valid event, then floods oversized payload to trigger quarantine
			mockSubscriptions[0]?.next?.(floodedEvent);
			expect(mockEvents.map((e) => e.id)).toContain(floodedEvent.id);

			const oversized: NostrEvent = {
				...floodedEvent,
				id: '9'.repeat(64),
				content: 'x'.repeat(2 * 1024 * 1024 + 1),
			};
			mockSubscriptions[0]?.next?.(oversized);

			// Flooded relay's exclusive event is evicted and its subscription unsubscribed
			expect(mockEvents.map((e) => e.id)).not.toContain(floodedEvent.id);
			expect(mockSubscriptions[0]?.unsubscribed).toBe(true);
			expect(isRelayIngestionHalted()).toBe(false);

			// Healthy relay continues delivering authentic events
			mockSubscriptions[1]?.next?.(honestEvent);
			expect(mockEvents.map((e) => e.id)).toEqual([honestEvent.id]);
		});

		it('latches relayIngestionHalted on stopRelayIngestion and blocks publishEvent until reconnect (X-f4c47a7257)', async () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);
			const validEvent = wrapSecrets({ K: 'V' }, sk, 'proj|dev').event as NostrEvent;

			connectAndSync(pubkey, ['wss://only-relay.example']);
			const oversized: NostrEvent = {
				...validEvent,
				id: '8'.repeat(64),
				content: 'x'.repeat(2 * 1024 * 1024 + 1),
			};
			mockSubscriptions[0]?.next?.(oversized);

			expect(isRelayIngestionHalted()).toBe(true);
			await expect(publishEvent(validEvent, ['wss://only-relay.example'])).rejects.toThrow(
				'safety bound',
			);

			// Explicit disconnect clears the latched halt
			disconnect();
			expect(isRelayIngestionHalted()).toBe(false);
		});

		it('actively closes and removes relayPool sockets on disconnect and ignores stale NIP-42 callbacks (F-a4bc99b8ab)', async () => {
			const pubkey = 'a'.repeat(64);
			connectAndSync(pubkey, [MANAGED_RELAY, 'wss://public.example']);
			const sockets = [...mockRelaysMap.values()];
			expect(sockets.length).toBeGreaterThan(0);

			disconnect();
			expect(mockRelayRemove).toHaveBeenCalledTimes(sockets.length);
			for (const relay of sockets) {
				expect(relay.close).toHaveBeenCalledTimes(1);
			}
			expect(mockRelaysMap.size).toBe(0);

			// watchManagedRelayAuthentication ignores challenges after unsubscribe
			let observer: ((challenge: string | null) => void) | undefined;
			const authenticate = vi.fn();
			const sub = watchManagedRelayAuthentication(
				{
					authenticated: false,
					challenge$: {
						subscribe(cb) {
							observer = cb;
							return new Subscription();
						},
					},
					authenticate,
				},
				vi.fn(),
				vi.fn(),
			);
			sub.unsubscribe();
			observer?.('late-challenge');
			expect(authenticate).not.toHaveBeenCalled();
		});
	});

	describe('NIP-42 authentication', () => {
		it('signs an AUTH template when the managed relay issues a challenge', async () => {
			let challengeObserver: ((challenge: string | null) => void) | undefined;
			const authenticate = vi.fn(
				async (signer: { signEvent: (event: EventTemplate) => Promise<NostrEvent> }) => {
					const event = await signer.signEvent({
						kind: 22242,
						created_at: 1,
						tags: [['challenge', 'challenge-value']],
						content: '',
					});
					expect(event.kind).toBe(22242);
					return { ok: true };
				},
			);
			const signAuthEvent = vi.fn(async (template: EventTemplate) => ({
				...template,
				id: 'signed-auth-id',
				pubkey: 'a'.repeat(64),
				sig: 'b'.repeat(128),
			}));
			const onError = vi.fn();
			const subscription = watchManagedRelayAuthentication(
				{
					authenticated: false,
					challenge$: {
						subscribe(observer) {
							challengeObserver = observer;
							return new Subscription();
						},
					},
					authenticate,
				},
				signAuthEvent,
				onError,
			);

			challengeObserver?.('challenge-value');
			await vi.waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
			expect(signAuthEvent).toHaveBeenCalledTimes(1);
			expect(onError).not.toHaveBeenCalled();
			subscription.unsubscribe();
		});
	});

	describe('embedded runtime relays', () => {
		it('uses normalized nonce-injected custom relays and rejects unsafe transports', () => {
			expect(
				getRuntimeRelays({
					relays: ['wss://custom.example', 'ws://127.0.0.1:4777'],
				}),
			).toEqual(['wss://custom.example/', 'ws://127.0.0.1:4777/']);
			expect(getRuntimeRelays({ relays: ['ws://remote.example'] })).toEqual(DEFAULT_RELAYS);
			expect(getRuntimeRelays({ relays: [] })).toEqual(DEFAULT_RELAYS);
		});
	});

	describe('Constants', () => {
		it('exports MANAGED_RELAY with correct URL', () => {
			expect(MANAGED_RELAY).toBe('wss://relay.redshiftapp.com');
		});

		it('exports MANAGED_RELAY_API with correct URL', () => {
			expect(MANAGED_RELAY_API).toBe('https://relay.redshiftapp.com');
		});

		it('exports DEFAULT_RELAYS array', () => {
			expect(DEFAULT_RELAYS).toBeInstanceOf(Array);
			expect(DEFAULT_RELAYS.length).toBeGreaterThan(0);
			expect(DEFAULT_RELAYS).toContain('wss://relay.damus.io');
		});

		it('MANAGED_RELAY is not in DEFAULT_RELAYS', () => {
			expect(DEFAULT_RELAYS).not.toContain(MANAGED_RELAY);
		});
	});

	describe('checkManagedRelayAccess', () => {
		// Use unique pubkeys for each test to avoid cache interference
		// Even though beforeEach clears the cache, using unique keys is more robust

		it('returns true when API returns paid: true', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000001';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: true }),
			});

			const result = await checkManagedRelayAccess(pubkey);
			expect(result).toBe(true);
		});

		it('returns false when API returns paid: false', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000002';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: false }),
			});

			const result = await checkManagedRelayAccess(pubkey);
			expect(result).toBe(false);
		});

		it('returns false when API response is not ok', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000003';
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 404,
			});

			const result = await checkManagedRelayAccess(pubkey);
			expect(result).toBe(false);
		});

		it('returns false when fetch throws an error', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000004';
			mockFetch.mockRejectedValueOnce(new Error('Network error'));

			const result = await checkManagedRelayAccess(pubkey);
			expect(result).toBe(false);
		});

		it('calls the correct API endpoint', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000005';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: false }),
			});

			await checkManagedRelayAccess(pubkey);

			expect(mockFetch).toHaveBeenCalledWith(
				`${MANAGED_RELAY_API}/api/check-payment?pubkey=${pubkey}`,
			);
		});

		it('uses cached result for same pubkey within TTL', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000006';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: true }),
			});

			// First call - should hit API
			const result1 = await checkManagedRelayAccess(pubkey);
			expect(result1).toBe(true);
			expect(mockFetch).toHaveBeenCalledTimes(1);

			// Second call - should use cache
			const result2 = await checkManagedRelayAccess(pubkey);
			expect(result2).toBe(true);
			expect(mockFetch).toHaveBeenCalledTimes(1); // Still 1, no new API call
		});

		it('bypasses cache for different pubkey', async () => {
			const pubkey1 = '0000000000000000000000000000000000000000000000000000000000000007';
			const pubkey2 = '0000000000000000000000000000000000000000000000000000000000000008';

			mockFetch
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ paid: true }),
				})
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ paid: false }),
				});

			// First pubkey
			const result1 = await checkManagedRelayAccess(pubkey1);
			expect(result1).toBe(true);

			// Different pubkey - should hit API again
			const result2 = await checkManagedRelayAccess(pubkey2);
			expect(result2).toBe(false);

			expect(mockFetch).toHaveBeenCalledTimes(2);
		});

		it('handles non-boolean paid value as false', async () => {
			const pubkey = '0000000000000000000000000000000000000000000000000000000000000009';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: 'yes' }), // string instead of boolean
			});

			const result = await checkManagedRelayAccess(pubkey);
			expect(result).toBe(false);
		});

		it('handles missing paid field as false', async () => {
			const pubkey = '000000000000000000000000000000000000000000000000000000000000000a';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ status: 'ok' }), // no paid field
			});

			const result = await checkManagedRelayAccess(pubkey);
			expect(result).toBe(false);
		});
	});

	describe('getRelaysForUser', () => {
		it('returns managed relay first when user has paid', async () => {
			const pubkey = '000000000000000000000000000000000000000000000000000000000000000b';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: true }),
			});

			const relays = await getRelaysForUser(pubkey);

			expect(relays[0]).toBe(MANAGED_RELAY);
			expect(relays).toContain(MANAGED_RELAY);
			expect(relays.length).toBe(DEFAULT_RELAYS.length + 1);
		});

		it('includes all default relays when user has paid', async () => {
			const pubkey = '000000000000000000000000000000000000000000000000000000000000000c';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: true }),
			});

			const relays = await getRelaysForUser(pubkey);

			for (const relay of DEFAULT_RELAYS) {
				expect(relays).toContain(relay);
			}
		});

		it('returns only default relays when user has not paid', async () => {
			const pubkey = '000000000000000000000000000000000000000000000000000000000000000d';
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ paid: false }),
			});

			const relays = await getRelaysForUser(pubkey);

			expect(relays).toEqual(DEFAULT_RELAYS);
			expect(relays).not.toContain(MANAGED_RELAY);
		});

		it('returns default relays on API error', async () => {
			const pubkey = '000000000000000000000000000000000000000000000000000000000000000e';
			mockFetch.mockRejectedValueOnce(new Error('Network error'));

			const relays = await getRelaysForUser(pubkey);

			expect(relays).toEqual(DEFAULT_RELAYS);
		});
	});

	describe('syncSecretsToManagedRelay', () => {
		const createAuthenticGiftWrap = (sk: Uint8Array, value: string): NostrEvent =>
			wrapSecrets({ KEY: value }, sk, 'project|dev').event as NostrEvent;

		const createMockEvent = (kind: number, id: string): NostrEvent => ({
			id,
			kind,
			pubkey: 'test-pubkey',
			created_at: Math.floor(Date.now() / 1000),
			content: 'test-content',
			tags: [],
			sig: 'test-sig',
		});

		beforeEach(() => {
			const sk = generateSecretKey();
			mockAuthKey.key = sk;
			mockAuthKey.pubkey = getPublicKey(sk);
		});

		it('returns zeros if already synced this session', async () => {
			// First sync
			const result1 = await syncSecretsToManagedRelay();
			expect(result1).toEqual({ synced: 0, errors: 0 });

			// Second sync should return zeros without doing anything
			const result2 = await syncSecretsToManagedRelay();
			expect(result2).toEqual({ synced: 0, errors: 0 });
		});

		it('syncs verified owner-authored kind 1059 gift-wrapped events and skips unauthenticated spam (F-016d8c72f6)', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			const authentic = createAuthenticGiftWrap(mockAuthKey.key!, 'val-1');
			const attackerKey = generateSecretKey();
			const attackerEvent = finalizeEvent(
				{
					kind: 1059,
					created_at: Math.floor(Date.now() / 1000),
					tags: [
						['p', mockAuthKey.pubkey!],
						['t', 'redshift-secrets'],
					],
					content: 'unauthenticated-spam-payload',
				},
				attackerKey,
			) as NostrEvent;
			store.__addMockEvent(authentic);
			store.__addMockEvent(attackerEvent);
			store.__addMockEvent(createMockEvent(1059, 'forged-1'));

			const result = await syncSecretsToManagedRelay();

			expect(result.synced).toBe(1);
			expect(result.errors).toBe(0);
			expect(mockPublish).toHaveBeenCalledTimes(1);
			expect(mockPublish).toHaveBeenCalledWith([MANAGED_RELAY], authentic);
		});

		it('skips plaintext kind 30078 (Redshift) metadata events on managed relay', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			const redshiftEvent = createMockEvent(30078, 'redshift-1');
			store.__addMockEvent(redshiftEvent);

			const result = await syncSecretsToManagedRelay();

			expect(result.synced).toBe(0);
			expect(result.errors).toBe(0);
			expect(mockPublish).not.toHaveBeenCalled();
		});

		it('ignores other event kinds', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			store.__addMockEvent(createMockEvent(0, 'profile-1')); // Kind 0 - profile
			store.__addMockEvent(createMockEvent(1, 'note-1')); // Kind 1 - note
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-1')); // Should be synced

			const result = await syncSecretsToManagedRelay();

			expect(result.synced).toBe(1);
			expect(mockPublish).toHaveBeenCalledTimes(1);
		});

		it('counts multiple synced verified kind 1059 events while excluding kind 30078', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-1'));
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-2'));
			store.__addMockEvent(createMockEvent(30078, 'redshift-1'));
			store.__addMockEvent(createMockEvent(30078, 'redshift-2'));

			const result = await syncSecretsToManagedRelay();

			expect(result.synced).toBe(2);
			expect(result.errors).toBe(0);
			expect(mockPublish).toHaveBeenCalledTimes(2);
		});

		it('counts errors when publish fails', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-1'));
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-2'));

			// First publish succeeds, second fails
			mockPublish
				.mockResolvedValueOnce(undefined)
				.mockRejectedValueOnce(new Error('Publish failed'));

			const result = await syncSecretsToManagedRelay();

			expect(result.synced).toBe(1);
			expect(result.errors).toBe(1);
		});

		it('continues syncing after an error', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-1'));
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-2'));
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-3'));

			// First fails, second and third succeed
			mockPublish
				.mockRejectedValueOnce(new Error('First failed'))
				.mockResolvedValueOnce(undefined)
				.mockResolvedValueOnce(undefined);

			const result = await syncSecretsToManagedRelay();

			expect(result.synced).toBe(2);
			expect(result.errors).toBe(1);
			expect(mockPublish).toHaveBeenCalledTimes(3);
		});

		it('sets synced flag to prevent duplicate syncs', async () => {
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-1'));

			// First sync
			await syncSecretsToManagedRelay();
			expect(mockPublish).toHaveBeenCalledTimes(1);

			// Add another event
			store.__addMockEvent(createAuthenticGiftWrap(mockAuthKey.key!, 'val-2'));

			// Second sync should not publish
			const result = await syncSecretsToManagedRelay();
			expect(result).toEqual({ synced: 0, errors: 0 });
			expect(mockPublish).toHaveBeenCalledTimes(1); // Still 1
		});
	});

	describe('resetManagedRelaySync', () => {
		it('allows sync to run again after reset', async () => {
			const sk = generateSecretKey();
			mockAuthKey.key = sk;
			mockAuthKey.pubkey = getPublicKey(sk);
			const store = eventStore as unknown as { __addMockEvent: (e: NostrEvent) => void };
			store.__addMockEvent(wrapSecrets({ KEY: 'val' }, sk, 'project|dev').event as NostrEvent);

			// First sync
			await syncSecretsToManagedRelay();
			expect(mockPublish).toHaveBeenCalledTimes(1);

			// Reset
			resetManagedRelaySync();

			// Second sync should work
			await syncSecretsToManagedRelay();
			expect(mockPublish).toHaveBeenCalledTimes(2);
		});
	});

	describe('clearPaymentCache', () => {
		it('clears cached payment status', async () => {
			const pubkey = '000000000000000000000000000000000000000000000000000000000000000f';
			mockFetch.mockResolvedValue({
				ok: true,
				json: async () => ({ paid: true }),
			});

			// First call caches the result
			await checkManagedRelayAccess(pubkey);
			expect(mockFetch).toHaveBeenCalledTimes(1);

			// Second call uses cache
			await checkManagedRelayAccess(pubkey);
			expect(mockFetch).toHaveBeenCalledTimes(1);

			// Clear cache
			clearPaymentCache();

			// Third call should hit API again
			await checkManagedRelayAccess(pubkey);
			expect(mockFetch).toHaveBeenCalledTimes(2);
		});
	});
});
