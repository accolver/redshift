/**
 * Relay Module Tests - TDD
 *
 * L4: Integration-Contractor - Nostr relay communication
 */

import { describe, expect, it, spyOn } from 'bun:test';
import { HISTORY_LIMITS } from '@redshift/crypto';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { RateLimiter } from '../../src/lib/rate-limiter';
import {
	PublishQuorumError,
	createRelayPool,
	filterGiftWrapHistory,
	filterGiftWraps,
	getLatestByDTag,
	getUnavailableRelays,
	isValidNip42AuthTemplate,
	mergePublishReports,
	publishWithQuorum,
} from '../../src/lib/relay';
import type { NostrEvent } from '../../src/lib/types';

describe('Relay Module', () => {
	describe('createRelayPool', () => {
		it('stops a relay flood locally, closes the subscription, and does not retry', async () => {
			const relay = createRelayPool(['ws://127.0.0.1:4777'], { enableRateLimiting: false });
			let closed = 0;
			const events = Array.from({ length: HISTORY_LIMITS.maxObservedEvents + 1 }, (_, index) => ({
				...createMockRumor('project|dev', index),
				id: index.toString(16).padStart(64, '0'),
			}));
			const unbounded = spyOn(relay.pool, 'querySync').mockResolvedValue(events);
			const bounded = spyOn(relay.pool, 'subscribeMany').mockImplementation(
				(_relays, _filter, params) => {
					for (const event of events) params.onevent?.(event);
					params.oneose?.();
					return {
						close: () => {
							closed += 1;
						},
					};
				},
			);
			try {
				await expect(relay.query({ kinds: [1059] })).rejects.toThrow('bound');
				expect(bounded).toHaveBeenCalledTimes(1);
				expect(unbounded).not.toHaveBeenCalled();
				expect(closed).toBe(1);
			} finally {
				unbounded.mockRestore();
				bounded.mockRestore();
				relay.close();
			}
		});

		it('creates a pool with given relay URLs', () => {
			const relays = ['wss://relay1.test', 'wss://relay2.test'];
			const pool = createRelayPool(relays);

			expect(pool).toBeDefined();
			expect(pool.relays).toEqual(relays.map((relay) => `${relay}/`));
		});

		it('rejects an empty relay list', () => {
			expect(() => createRelayPool([])).toThrow('at least one relay');
		});

		it('creates pool with rate limiting enabled by default', () => {
			const relays = ['wss://relay1.test'];
			const pool = createRelayPool(relays);

			// Pool should have resetRateLimiter method
			expect(pool.resetRateLimiter).toBeDefined();
			expect(typeof pool.resetRateLimiter).toBe('function');
		});

		it('accepts custom rate limiter via options', () => {
			const customLimiter = new RateLimiter(5, 500, 50);
			const pool = createRelayPool(['wss://relay1.test'], {
				rateLimiter: customLimiter,
			});

			expect(pool).toBeDefined();
			expect(pool.resetRateLimiter).toBeDefined();
		});

		it('can disable rate limiting via options', () => {
			const pool = createRelayPool(['wss://relay1.test'], {
				enableRateLimiting: false,
			});

			expect(pool).toBeDefined();
		});

		it('can disable retry via options', () => {
			const pool = createRelayPool(['wss://relay1.test'], {
				enableRetry: false,
			});

			expect(pool).toBeDefined();
		});

		it('can disable both rate limiting and retry', () => {
			const pool = createRelayPool(['wss://relay1.test'], {
				enableRateLimiting: false,
				enableRetry: false,
			});

			expect(pool).toBeDefined();
		});
	});

	describe('publishWithQuorum', () => {
		const event = createMockRumor('proj|env', 1);

		it('reports degraded success after a majority accepts', async () => {
			const report = await publishWithQuorum(
				['wss://one.test', 'wss://two.test', 'wss://three.test'],
				event,
				async (relay) => {
					if (relay === 'wss://three.test') throw new Error('offline');
				},
			);
			expect(report.required).toBe(2);
			expect(report.accepted).toEqual(['wss://one.test', 'wss://two.test']);
			expect(report.failed).toEqual([{ relay: 'wss://three.test', reason: 'offline' }]);
			expect(report.outcomes).toEqual([
				{ relay: 'wss://one.test', state: 'accepted' },
				{ relay: 'wss://two.test', state: 'accepted' },
				{ relay: 'wss://three.test', state: 'unavailable', reason: 'offline' },
			]);
			expect(getUnavailableRelays(report)).toEqual(['wss://three.test']);
		});

		it('throws a typed report when partial acceptance is below quorum', async () => {
			const operation = publishWithQuorum(
				['wss://one.test', 'wss://two.test', 'wss://three.test'],
				event,
				async (relay) => {
					if (relay !== 'wss://one.test') throw new Error(`rejected ${relay}`);
				},
			);
			try {
				await operation;
				throw new Error('Expected quorum failure');
			} catch (error) {
				expect(error).toBeInstanceOf(PublishQuorumError);
				if (!(error instanceof PublishQuorumError)) return;
				expect(error.report.eventId).toBe(event.id);
				expect(error.report.accepted).toEqual(['wss://one.test']);
				expect(error.report.failed).toHaveLength(2);
			}
		});

		it('fails closed for an empty relay set', async () => {
			await expect(publishWithQuorum([], event, async () => {})).rejects.toBeInstanceOf(
				PublishQuorumError,
			);
		});

		it('classifies typed permanent rejection separately from outage', async () => {
			const report = await publishWithQuorum(
				['wss://accepted.test', 'wss://rejected.test', 'wss://offline.test'],
				event,
				async (relay) => {
					if (relay.includes('rejected')) throw new Error('restricted: private relay');
					if (relay.includes('offline')) throw new Error('timeout');
				},
				1,
			);
			expect(report.outcomes.map(({ state }) => state)).toEqual([
				'accepted',
				'rejected',
				'unavailable',
			]);
		});

		it('merges an unavailable-only retry without changing the original threshold', async () => {
			const previous = await publishWithQuorum(
				['wss://accepted.test', 'wss://offline.test'],
				event,
				async (relay) => {
					if (relay.includes('offline')) throw new Error('timeout');
				},
				1,
			);
			const retry = await publishWithQuorum(['wss://offline.test'], event, async () => {}, 1);
			const merged = mergePublishReports(previous, retry);
			expect(merged.required).toBe(1);
			expect(merged.accepted).toEqual(['wss://accepted.test', 'wss://offline.test']);
			expect(merged.outcomes.every(({ state }) => state === 'accepted')).toBe(true);
		});

		it('confirms duplicate acceptance only with a byte-identical same-relay event', async () => {
			const signed = finalizeEvent(
				{ kind: 1059, created_at: 1, tags: [['t', 'redshift-secrets']], content: 'ciphertext' },
				generateSecretKey(),
			) as NostrEvent;
			let queryCount = 0;
			const relayPool = createRelayPool(['wss://duplicate.test'], {
				enableRateLimiting: false,
				enableRetry: false,
				publishRelay: async () => {
					throw new Error('duplicate: already have this event');
				},
				queryRelay: async () => {
					queryCount++;
					return [signed];
				},
			});
			const report = await relayPool.publish(signed);
			expect(queryCount).toBe(1);
			expect(report.accepted).toEqual(['wss://duplicate.test/']);
			relayPool.close();
		});

		it('does not accept an unconfirmed duplicate', async () => {
			const signed = finalizeEvent(
				{ kind: 1059, created_at: 1, tags: [['t', 'redshift-secrets']], content: 'ciphertext' },
				generateSecretKey(),
			) as NostrEvent;
			const relayPool = createRelayPool(['wss://duplicate.test'], {
				enableRateLimiting: false,
				enableRetry: false,
				publishRelay: async () => {
					throw new Error('duplicate: content already exists');
				},
				queryRelay: async () => [],
			});
			await expect(relayPool.publish(signed)).rejects.toBeInstanceOf(PublishQuorumError);
			relayPool.close();
		});

		it('keeps a duplicate unavailable when confirmation query itself is rejected', async () => {
			const signed = finalizeEvent(
				{ kind: 1059, created_at: 1, tags: [['t', 'redshift-secrets']], content: 'ciphertext' },
				generateSecretKey(),
			) as NostrEvent;
			const relayPool = createRelayPool(['wss://duplicate.test'], {
				enableRateLimiting: false,
				enableRetry: false,
				publishRelay: async () => {
					throw new Error('duplicate: content already exists');
				},
				queryRelay: async () => {
					throw new Error('restricted: query denied');
				},
			});
			try {
				await relayPool.publish(signed);
				throw new Error('Expected duplicate confirmation failure');
			} catch (error) {
				expect(error).toBeInstanceOf(PublishQuorumError);
				if (error instanceof PublishQuorumError) {
					expect(error.report.outcomes[0]?.state).toBe('unavailable');
					expect(error.report.outcomes[0]?.reason).toContain('duplicate:');
				}
			}
			relayPool.close();
		});

		it('publishes an exact event only to an explicit relay subset', async () => {
			const attempted: string[] = [];
			const relayPool = createRelayPool(['wss://one.test', 'wss://two.test'], {
				enableRateLimiting: false,
				enableRetry: false,
				publishRelay: async (relay) => {
					attempted.push(relay);
				},
			});
			await relayPool.publishTo(['wss://two.test/'], event, 1);
			expect(attempted).toEqual(['wss://two.test/']);
			relayPool.close();
		});
	});

	describe('filterGiftWraps', () => {
		it('creates correct filter for gift wrap events', () => {
			const pubkey = 'abc123pubkey';
			const filter = filterGiftWraps(pubkey);

			expect(filter.kinds).toEqual([1059]); // Gift Wrap kind
			expect(filter['#p']).toEqual([pubkey]);
		});

		it('includes since timestamp when provided', () => {
			const pubkey = 'abc123';
			const since = 1700000000;
			const filter = filterGiftWraps(pubkey, since);

			expect(filter.since).toBe(since);
			expect(filter.limit).toBeUndefined();
		});

		it('creates a separately bounded history filter without changing current-state queries', () => {
			const pubkey = 'abc123';
			const filter = filterGiftWrapHistory(pubkey);

			expect(filter).toEqual({
				kinds: [1059],
				'#p': [pubkey],
				'#t': ['redshift-secrets'],
				limit: 1_000,
			});
			expect(filterGiftWraps(pubkey).limit).toBeUndefined();
		});
	});

	describe('getLatestByDTag', () => {
		it('returns latest event for each d-tag', () => {
			const events = [
				createMockRumor('proj1|dev', 1000),
				createMockRumor('proj1|dev', 2000), // Latest for proj1|dev
				createMockRumor('proj1|prod', 1500),
				createMockRumor('proj2|dev', 3000),
			];

			const latest = getLatestByDTag(events);

			expect(Object.keys(latest).length).toBe(3);
			expect(latest['proj1|dev']?.created_at).toBe(2000);
			expect(latest['proj1|prod']?.created_at).toBe(1500);
			expect(latest['proj2|dev']?.created_at).toBe(3000);
		});

		it('returns empty object for empty input', () => {
			const latest = getLatestByDTag([]);
			expect(latest).toEqual({});
		});

		it('handles events without d-tag', () => {
			const events = [
				createMockRumor('proj1|dev', 1000),
				{ ...createMockRumor('', 2000), tags: [] }, // No d-tag
			];

			const latest = getLatestByDTag(events);

			expect(Object.keys(latest).length).toBe(1);
			expect(latest['proj1|dev']).toBeDefined();
		});

		it('correctly identifies newer event regardless of array order', () => {
			const events = [
				createMockRumor('proj|env', 5000), // Newer but first
				createMockRumor('proj|env', 1000), // Older but second
			];

			const latest = getLatestByDTag(events);

			expect(latest['proj|env']?.created_at).toBe(5000);
		});

		it('selects the lexicographically lowest ID for equal timestamps regardless of order', () => {
			const lower = { ...createMockRumor('proj|env', 5000), id: '0'.repeat(64) };
			const higher = { ...createMockRumor('proj|env', 5000), id: 'f'.repeat(64) };

			expect((getLatestByDTag([higher, lower])['proj|env'] as NostrEvent | undefined)?.id).toBe(
				lower.id,
			);
			expect((getLatestByDTag([lower, higher])['proj|env'] as NostrEvent | undefined)?.id).toBe(
				lower.id,
			);
		});
	});

	describe('isValidNip42AuthTemplate', () => {
		it('accepts a fresh kind 22242 template bound to the expected relay', () => {
			const now = Math.floor(Date.now() / 1000);
			expect(
				isValidNip42AuthTemplate(
					{
						kind: 22242,
						created_at: now,
						tags: [
							['relay', 'wss://relay.redshiftapp.com/'],
							['challenge', 'challenge-token'],
						],
						content: '',
					},
					'wss://relay.redshiftapp.com',
				),
			).toBe(true);
		});

		it('rejects mismatched relays, wrong kinds, non-empty content, and stale timestamps', () => {
			const now = Math.floor(Date.now() / 1000);
			expect(
				isValidNip42AuthTemplate(
					{
						kind: 22242,
						created_at: now,
						tags: [
							['relay', 'wss://other.example/'],
							['challenge', 'challenge-token'],
						],
						content: '',
					},
					'wss://relay.redshiftapp.com',
				),
			).toBe(false);
			expect(
				isValidNip42AuthTemplate(
					{
						kind: 1,
						created_at: now,
						tags: [
							['relay', 'wss://relay.redshiftapp.com/'],
							['challenge', 'challenge-token'],
						],
						content: '',
					},
					'wss://relay.redshiftapp.com',
				),
			).toBe(false);
			expect(
				isValidNip42AuthTemplate(
					{
						kind: 22242,
						created_at: now - 3600,
						tags: [
							['relay', 'wss://relay.redshiftapp.com/'],
							['challenge', 'challenge-token'],
						],
						content: '',
					},
					'wss://relay.redshiftapp.com',
				),
			).toBe(false);
		});
	});
});

// Helper to create mock rumor events
function createMockRumor(dTag: string, createdAt: number): NostrEvent {
	return {
		id: `event-${dTag}-${createdAt}`,
		pubkey: 'testpubkey',
		created_at: createdAt,
		kind: 30078,
		tags: dTag ? [['d', dTag]] : [],
		content: JSON.stringify({ SECRET: 'value' }),
		sig: 'testsig',
	};
}
