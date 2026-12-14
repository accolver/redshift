import { describe, expect, it } from 'bun:test';
import {
	IP_PUBLISH_RATE_LIMIT,
	MAX_AUTH_CONNECTIONS_PER_CLIENT,
	MAX_PRINCIPAL_SUBSCRIPTIONS,
	PUBKEY_RATE_LIMIT,
} from '../src/config';
import { PrincipalQuota } from '../src/quota-object';

interface TestStorageTransaction {
	get<T>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<void>;
	delete(key: string | string[]): Promise<boolean | number>;
}

function createQuota() {
	const values = new Map<string, unknown>();
	let scheduledAlarm: number | null = null;
	const deleteKey = async (key: string | string[]) => {
		if (Array.isArray(key)) {
			let deleted = 0;
			for (const k of key) {
				if (values.delete(k)) deleted++;
			}
			return deleted;
		}
		return values.delete(key);
	};
	const transaction: TestStorageTransaction = {
		async get<T>(key: string) {
			const val = values.get(key);
			return val === undefined ? undefined : (structuredClone(val) as T);
		},
		async put(key: string, value: unknown) {
			values.set(key, structuredClone(value));
		},
		delete: deleteKey,
	};
	const storage = {
		async transaction<T>(callback: (transaction: TestStorageTransaction) => Promise<T>) {
			return callback(transaction);
		},
		async get<T>(key: string) {
			return transaction.get<T>(key);
		},
		async put(key: string, value: unknown) {
			await transaction.put(key, value);
		},
		delete: deleteKey,
		async list<T>(options?: { prefix?: string; limit?: number; startAfter?: string }) {
			const keys = Array.from(values.keys()).sort();
			const result = new Map<string, T>();
			for (const key of keys) {
				if (options?.prefix && !key.startsWith(options.prefix)) continue;
				if (options?.startAfter && key <= options.startAfter) continue;
				result.set(key, structuredClone(values.get(key)) as T);
				if (options?.limit && result.size >= options.limit) break;
			}
			return result;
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
	};
	const quota = new PrincipalQuota({ storage } as unknown as DurableObjectState);
	return { quota, values, getAlarm: () => scheduledAlarm };
}

async function apply(quota: PrincipalQuota, body: Record<string, unknown>) {
	const response = await quota.fetch(
		new Request('https://quota.internal/', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	);
	return response.json() as Promise<{ allowed: boolean; validSubscriptionIds?: string[] }>;
}

describe('durable cross-region principal quota', () => {
	it('persists one publish bucket per principal', async () => {
		const { quota } = createQuota();
		for (let index = 0; index < PUBKEY_RATE_LIMIT.capacity; index++) {
			expect((await apply(quota, { action: 'consume-publish', principal: 'owner' })).allowed).toBe(
				true,
			);
		}
		expect((await apply(quota, { action: 'consume-publish', principal: 'owner' })).allowed).toBe(
			false,
		);
		expect(
			(await apply(quota, { action: 'consume-publish', principal: 'different' })).allowed,
		).toBe(true);
	});

	it('enforces per-IP publish rate limits across Sybil pubkeys', async () => {
		const { quota } = createQuota();
		const attackerIp = '198.51.100.77';
		for (let index = 0; index < IP_PUBLISH_RATE_LIMIT.capacity; index++) {
			expect(
				(
					await apply(quota, {
						action: 'consume-publish',
						principal: `sybil-${index}`,
						clientKey: attackerIp,
					})
				).allowed,
			).toBe(true);
		}
		// Even with a brand-new Sybil pubkey, the IP bucket blocks further publishes
		expect(
			(
				await apply(quota, {
					action: 'consume-publish',
					principal: 'sybil-overflow',
					clientKey: attackerIp,
				})
			).allowed,
		).toBe(false);
		// A different IP is unaffected
		expect(
			(
				await apply(quota, {
					action: 'consume-publish',
					principal: 'legit-user',
					clientKey: '203.0.113.55',
				})
			).allowed,
		).toBe(true);
	});

	it('caps authenticated sessions per IP and atomically releases preauth lease', async () => {
		const { quota, values } = createQuota();
		const ip = '198.51.100.90';
		await apply(quota, { action: 'reserve-preauth', sessionId: 'sess-0', clientKey: ip });
		expect(values.has('preauth')).toBe(true);

		for (let index = 0; index < MAX_AUTH_CONNECTIONS_PER_CLIENT; index++) {
			expect(
				(
					await apply(quota, {
						action: 'reserve-auth-session',
						sessionId: `sess-${index}`,
						clientKey: ip,
					})
				).allowed,
			).toBe(true);
		}
		// Preauth key deleted once empty
		expect(values.has('preauth')).toBe(false);

		// Additional authenticated session from the same IP is denied
		expect(
			(
				await apply(quota, {
					action: 'reserve-auth-session',
					sessionId: 'sess-overflow',
					clientKey: ip,
				})
			).allowed,
		).toBe(false);

		// Releasing a session frees the slot
		await apply(quota, { action: 'release-session', principal: 'owner', sessionId: 'sess-0' });
		expect(
			(
				await apply(quota, {
					action: 'reserve-auth-session',
					sessionId: 'sess-overflow',
					clientKey: ip,
				})
			).allowed,
		).toBe(true);
	});

	it('caps subscriptions shared by all regional sessions and releases a session', async () => {
		const { quota } = createQuota();
		for (let index = 0; index < MAX_PRINCIPAL_SUBSCRIPTIONS; index++) {
			expect(
				(
					await apply(quota, {
						action: 'reserve-subscription',
						principal: 'owner',
						sessionId: `session-${index}`,
						subscriptionId: 'sub',
					})
				).allowed,
			).toBe(true);
		}
		expect(
			(
				await apply(quota, {
					action: 'reserve-subscription',
					principal: 'owner',
					sessionId: 'overflow',
					subscriptionId: 'sub',
				})
			).allowed,
		).toBe(false);
		await apply(quota, {
			action: 'release-session',
			principal: 'owner',
			sessionId: 'session-0',
		});
		expect(
			(
				await apply(quota, {
					action: 'reserve-subscription',
					principal: 'owner',
					sessionId: 'overflow',
					subscriptionId: 'sub',
				})
			).allowed,
		).toBe(true);

		// Releasing all subscriptions deletes the empty subscriptions:* key
		const { quota: q2, values: v2 } = createQuota();
		await apply(q2, {
			action: 'reserve-subscription',
			principal: 'solo',
			sessionId: 's1',
			subscriptionId: 'sub1',
		});
		expect(v2.has('subscriptions:solo')).toBe(true);
		await apply(q2, {
			action: 'release-subscription',
			principal: 'solo',
			sessionId: 's1',
			subscriptionId: 'sub1',
		});
		expect(v2.has('subscriptions:solo')).toBe(false);
	});

	it('renews active subscription leases and caps over-quota renewals', async () => {
		const { quota } = createQuota();
		const subIds = Array.from({ length: MAX_PRINCIPAL_SUBSCRIPTIONS + 5 }, (_, i) => `sub-${i}`);
		const renewed = await apply(quota, {
			action: 'renew-session',
			principal: 'owner',
			sessionId: 's1',
			subscriptionIds: subIds,
			clientKey: '203.0.113.10',
		});
		expect(renewed.allowed).toBe(true);
		expect(renewed.validSubscriptionIds?.length).toBe(MAX_PRINCIPAL_SUBSCRIPTIONS);
	});

	it('expires idle rate:* and expired subscriptions:* keys in alarm()', async () => {
		const { quota, values, getAlarm } = createQuota();
		await apply(quota, { action: 'consume-publish', principal: 'idle-user' });
		expect(values.has('rate:publish:idle-user')).toBe(true);
		expect(getAlarm()).not.toBeNull();

		// Backdate updatedAt beyond RATE_KEY_IDLE_MS (5 min)
		values.set('rate:publish:idle-user', { tokens: 49, updatedAt: Date.now() - 10 * 60 * 1000 });
		values.set('subscriptions:expired-user', {
			entries: { 's1\0sub1': Date.now() - 1000 },
		});

		await quota.alarm();

		expect(values.has('rate:publish:idle-user')).toBe(false);
		expect(values.has('subscriptions:expired-user')).toBe(false);
	});

	it('caps pre-auth leases per client key so one client cannot exhaust global slots', async () => {
		const { quota } = createQuota();
		for (let index = 0; index < 10; index++) {
			expect(
				(
					await apply(quota, {
						action: 'reserve-preauth',
						sessionId: `attacker-${index}`,
						clientKey: '198.51.100.10',
					})
				).allowed,
			).toBe(true);
		}
		expect(
			(
				await apply(quota, {
					action: 'reserve-preauth',
					sessionId: 'attacker-overflow',
					clientKey: '198.51.100.10',
				})
			).allowed,
		).toBe(false);
		expect(
			(
				await apply(quota, {
					action: 'reserve-preauth',
					sessionId: 'legit-0',
					clientKey: '203.0.113.20',
				})
			).allowed,
		).toBe(true);
	});
});
