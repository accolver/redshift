import {
	IP_PUBLISH_RATE_LIMIT,
	IP_REQ_RATE_LIMIT,
	MAX_AUTH_CONNECTIONS_PER_CLIENT,
	MAX_GLOBAL_AUTH_CONNECTIONS,
	MAX_PREAUTH_HANDSHAKE_MS,
	MAX_PRINCIPAL_SUBSCRIPTIONS,
	PUBKEY_RATE_LIMIT,
	REQ_RATE_LIMIT,
} from './config';

interface RateState {
	tokens: number;
	updatedAt: number;
}

interface LeaseState {
	entries: Record<string, number>;
}

interface ClientLeaseEntry {
	expiresAt: number;
	clientKey?: string;
}

interface ClientLeaseState {
	entries: Record<string, ClientLeaseEntry | number>;
}

type QuotaAction =
	| 'consume-publish'
	| 'consume-request'
	| 'reserve-subscription'
	| 'release-subscription'
	| 'release-session'
	| 'reserve-preauth'
	| 'release-preauth'
	| 'reserve-auth-session'
	| 'release-auth-session'
	| 'renew-session';

interface QuotaRequest {
	action: QuotaAction;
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

const SUBSCRIPTION_LEASE_MS = 60 * 60 * 1000;
const AUTH_SESSION_LEASE_MS = 60 * 60 * 1000;
const PREAUTH_LEASE_MS = MAX_PREAUTH_HANDSHAKE_MS;
const MAX_PREAUTH_CONNECTIONS = 500;
const MAX_PREAUTH_PER_CLIENT = 10;
const RATE_KEY_IDLE_MS = 5 * 60 * 1000;
const CLEANUP_ALARM_DELAY_MS = 5 * 60 * 1000;
const CLEANUP_PAGE_SIZE = 128;

function isQuotaRequest(value: unknown): value is QuotaRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<QuotaRequest>;
	return typeof request.action === 'string';
}

async function deleteKeyIfSupported(
	storage: Pick<DurableObjectTransaction, 'put'> &
		Partial<Pick<DurableObjectTransaction, 'delete'>>,
	key: string,
	emptyFallback: unknown,
) {
	if (typeof storage.delete === 'function') {
		await storage.delete(key);
	} else {
		await storage.put(key, emptyFallback);
	}
}

export class PrincipalQuota implements DurableObject {
	constructor(private readonly state: DurableObjectState) {}

	async fetch(request: Request) {
		if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
		const body: unknown = await request.json();
		if (!isQuotaRequest(body)) return Response.json({ allowed: false }, { status: 400 });
		const result = await this.apply(body);
		return Response.json(result);
	}

	async alarm(): Promise<void> {
		if (typeof this.state.storage.list !== 'function') return;
		const now = Date.now();
		let startAfter: string | undefined;
		let hasRemainingKeys = false;

		for (;;) {
			const page = await this.state.storage.list<unknown>({
				limit: CLEANUP_PAGE_SIZE,
				...(startAfter ? { startAfter } : {}),
			});
			if (page.size === 0) break;

			let lastKey: string | undefined;
			const keysToDelete: string[] = [];

			for (const [key, value] of page) {
				lastKey = key;
				if (key.startsWith('rate:')) {
					const rateState = value as RateState | undefined;
					if (!rateState || now - rateState.updatedAt >= RATE_KEY_IDLE_MS) {
						keysToDelete.push(key);
					} else {
						hasRemainingKeys = true;
					}
				} else if (key.startsWith('subscriptions:')) {
					const leaseState = value as LeaseState | undefined;
					if (!leaseState || !leaseState.entries) {
						keysToDelete.push(key);
						continue;
					}
					let changed = false;
					for (const [entry, expiresAt] of Object.entries(leaseState.entries)) {
						if (expiresAt <= now) {
							delete leaseState.entries[entry];
							changed = true;
						}
					}
					if (Object.keys(leaseState.entries).length === 0) {
						keysToDelete.push(key);
					} else {
						if (changed) {
							await this.state.storage.put(key, leaseState);
						}
						hasRemainingKeys = true;
					}
				} else if (key === 'preauth' || key === 'auth-sessions') {
					const leaseState = value as ClientLeaseState | undefined;
					if (!leaseState || !leaseState.entries) {
						keysToDelete.push(key);
						continue;
					}
					let changed = false;
					for (const [entry, raw] of Object.entries(leaseState.entries)) {
						const expiresAt = typeof raw === 'number' ? raw : raw.expiresAt;
						if (expiresAt <= now) {
							delete leaseState.entries[entry];
							changed = true;
						}
					}
					if (Object.keys(leaseState.entries).length === 0) {
						keysToDelete.push(key);
					} else {
						if (changed) {
							await this.state.storage.put(key, leaseState);
						}
						hasRemainingKeys = true;
					}
				} else {
					hasRemainingKeys = true;
				}
			}

			if (keysToDelete.length > 0 && typeof this.state.storage.delete === 'function') {
				await this.state.storage.delete(keysToDelete);
			}

			if (page.size < CLEANUP_PAGE_SIZE || !lastKey) break;
			startAfter = lastKey;
		}

		if (hasRemainingKeys && typeof this.state.storage.setAlarm === 'function') {
			await this.state.storage.setAlarm(Date.now() + CLEANUP_ALARM_DELAY_MS);
		}
	}

	private async scheduleCleanupAlarmIfNeeded() {
		if (
			typeof this.state.storage.getAlarm !== 'function' ||
			typeof this.state.storage.setAlarm !== 'function'
		) {
			return;
		}
		const existing = await this.state.storage.getAlarm();
		if (existing === null) {
			await this.state.storage.setAlarm(Date.now() + CLEANUP_ALARM_DELAY_MS);
		}
	}

	private async apply(request: QuotaRequest): Promise<QuotaResponse> {
		switch (request.action) {
			case 'consume-publish':
				return {
					allowed: request.principal
						? await this.consume(
								'publish',
								request.principal,
								PUBKEY_RATE_LIMIT,
								request.clientKey,
								IP_PUBLISH_RATE_LIMIT,
							)
						: false,
				};
			case 'consume-request':
				return {
					allowed: request.principal
						? await this.consume(
								'request',
								request.principal,
								REQ_RATE_LIMIT,
								request.clientKey,
								IP_REQ_RATE_LIMIT,
							)
						: false,
				};
			case 'reserve-subscription':
				return {
					allowed:
						request.principal && request.sessionId && request.subscriptionId
							? await this.reserveSubscription(
									request.principal,
									request.sessionId,
									request.subscriptionId,
								)
							: false,
				};
			case 'release-subscription':
				return {
					allowed:
						request.principal && request.sessionId && request.subscriptionId
							? await this.releaseSubscription(
									request.principal,
									request.sessionId,
									request.subscriptionId,
								)
							: false,
				};
			case 'release-session':
				return {
					allowed:
						request.principal && request.sessionId
							? await this.releaseSession(request.principal, request.sessionId)
							: false,
				};
			case 'reserve-preauth':
				return {
					allowed: request.sessionId
						? await this.reserveClientLease(
								'preauth',
								request.sessionId,
								PREAUTH_LEASE_MS,
								MAX_PREAUTH_CONNECTIONS,
								MAX_PREAUTH_PER_CLIENT,
								request.clientKey,
							)
						: false,
				};
			case 'release-preauth':
				return {
					allowed: request.sessionId
						? await this.releaseClientLease('preauth', request.sessionId)
						: false,
				};
			case 'reserve-auth-session':
				return {
					allowed: request.sessionId
						? await this.reserveAuthSession(request.sessionId, request.clientKey)
						: false,
				};
			case 'release-auth-session':
				return {
					allowed: request.sessionId
						? await this.releaseClientLease('auth-sessions', request.sessionId)
						: false,
				};
			case 'renew-session':
				return request.principal && request.sessionId
					? await this.renewSession(
							request.principal,
							request.sessionId,
							Array.isArray(request.subscriptionIds) ? request.subscriptionIds : [],
							request.clientKey,
						)
					: { allowed: false, validSubscriptionIds: [] };
			default:
				return { allowed: false };
		}
	}

	private async consume(
		type: 'publish' | 'request',
		principal: string,
		principalConfig: { rate: number; capacity: number },
		clientKey?: string,
		ipConfig?: { rate: number; capacity: number },
	) {
		const allowed = await this.state.storage.transaction(async (transaction) => {
			const now = Date.now();
			const principalKey = `rate:${type}:${principal}`;
			const previousPrincipal = await transaction.get<RateState>(principalKey);
			const principalElapsed = previousPrincipal
				? Math.max(0, now - previousPrincipal.updatedAt)
				: 0;
			const principalAvailable = previousPrincipal
				? Math.min(
						principalConfig.capacity,
						previousPrincipal.tokens + principalElapsed * principalConfig.rate,
					)
				: principalConfig.capacity;

			let ipAvailable = Number.POSITIVE_INFINITY;
			const ipKey = clientKey && ipConfig ? `rate:ip-${type}:${clientKey}` : null;
			if (ipKey && ipConfig) {
				const previousIp = await transaction.get<RateState>(ipKey);
				const ipElapsed = previousIp ? Math.max(0, now - previousIp.updatedAt) : 0;
				ipAvailable = previousIp
					? Math.min(ipConfig.capacity, previousIp.tokens + ipElapsed * ipConfig.rate)
					: ipConfig.capacity;
			}

			const bothAllowed = principalAvailable >= 1 && ipAvailable >= 1;

			if (bothAllowed) {
				await transaction.put(principalKey, {
					tokens: principalAvailable - 1,
					updatedAt: now,
				} satisfies RateState);
				if (ipKey) {
					await transaction.put(ipKey, {
						tokens: ipAvailable - 1,
						updatedAt: now,
					} satisfies RateState);
				}
			} else {
				// Update refilled state without deducting when rejected, or delete if full
				if (previousPrincipal) {
					if (principalAvailable >= principalConfig.capacity) {
						await deleteKeyIfSupported(transaction, principalKey, {
							tokens: principalConfig.capacity,
							updatedAt: now,
						} satisfies RateState);
					} else {
						await transaction.put(principalKey, {
							tokens: principalAvailable,
							updatedAt: now,
						} satisfies RateState);
					}
				}
				if (ipKey && ipConfig && ipAvailable < ipConfig.capacity) {
					await transaction.put(ipKey, {
						tokens: ipAvailable,
						updatedAt: now,
					} satisfies RateState);
				}
			}
			return bothAllowed;
		});
		if (allowed) {
			await this.scheduleCleanupAlarmIfNeeded();
		}
		return allowed;
	}

	private async reserveSubscription(principal: string, sessionId: string, subscriptionId: string) {
		const allowed = await this.state.storage.transaction(async (transaction) => {
			const key = `subscriptions:${principal}`;
			const state = (await transaction.get<LeaseState>(key)) ?? { entries: {} };
			const now = Date.now();
			let pruned = false;
			for (const [entry, expiresAt] of Object.entries(state.entries)) {
				if (expiresAt <= now) {
					delete state.entries[entry];
					pruned = true;
				}
			}
			const entry = `${sessionId}\0${subscriptionId}`;
			if (
				!Object.prototype.hasOwnProperty.call(state.entries, entry) &&
				Object.keys(state.entries).length >= MAX_PRINCIPAL_SUBSCRIPTIONS
			) {
				if (pruned) {
					if (Object.keys(state.entries).length === 0) {
						await deleteKeyIfSupported(transaction, key, { entries: {} });
					} else {
						await transaction.put(key, state);
					}
				}
				return false;
			}
			state.entries[entry] = now + SUBSCRIPTION_LEASE_MS;
			await transaction.put(key, state);
			return true;
		});
		if (allowed) {
			await this.scheduleCleanupAlarmIfNeeded();
		}
		return allowed;
	}

	private async releaseSubscription(principal: string, sessionId: string, subscriptionId: string) {
		return this.state.storage.transaction(async (transaction) => {
			const key = `subscriptions:${principal}`;
			const state = await transaction.get<LeaseState>(key);
			if (!state) return true;
			const now = Date.now();
			delete state.entries[`${sessionId}\0${subscriptionId}`];
			for (const [entry, expiresAt] of Object.entries(state.entries)) {
				if (expiresAt <= now) delete state.entries[entry];
			}
			if (Object.keys(state.entries).length === 0) {
				await deleteKeyIfSupported(transaction, key, { entries: {} });
			} else {
				await transaction.put(key, state);
			}
			return true;
		});
	}

	private async releaseSession(principal: string, sessionId: string) {
		return this.state.storage.transaction(async (transaction) => {
			const now = Date.now();
			const subKey = `subscriptions:${principal}`;
			const state = await transaction.get<LeaseState>(subKey);
			if (state) {
				const prefix = `${sessionId}\0`;
				for (const [entry, expiresAt] of Object.entries(state.entries)) {
					if (entry.startsWith(prefix) || expiresAt <= now) {
						delete state.entries[entry];
					}
				}
				if (Object.keys(state.entries).length === 0) {
					await deleteKeyIfSupported(transaction, subKey, { entries: {} });
				} else {
					await transaction.put(subKey, state);
				}
			}

			// Also release auth-sessions and preauth leases for this session
			for (const leaseKey of ['auth-sessions', 'preauth'] as const) {
				const leaseState = await transaction.get<ClientLeaseState>(leaseKey);
				if (leaseState && Object.prototype.hasOwnProperty.call(leaseState.entries, sessionId)) {
					delete leaseState.entries[sessionId];
					if (Object.keys(leaseState.entries).length === 0) {
						await deleteKeyIfSupported(transaction, leaseKey, { entries: {} });
					} else {
						await transaction.put(leaseKey, leaseState);
					}
				}
			}
			return true;
		});
	}

	private async reserveAuthSession(sessionId: string, clientKey?: string) {
		const allowed = await this.state.storage.transaction(async (transaction) => {
			const now = Date.now();
			const key = 'auth-sessions';
			const state = (await transaction.get<ClientLeaseState>(key)) ?? { entries: {} };
			let clientActive = 0;
			for (const [entry, raw] of Object.entries(state.entries)) {
				const expiresAt = typeof raw === 'number' ? raw : raw.expiresAt;
				if (expiresAt <= now) {
					delete state.entries[entry];
					continue;
				}
				if (
					clientKey &&
					entry !== sessionId &&
					typeof raw !== 'number' &&
					raw.clientKey === clientKey
				) {
					clientActive += 1;
				}
			}
			if (clientKey && clientActive >= MAX_AUTH_CONNECTIONS_PER_CLIENT) {
				return false;
			}
			if (
				!Object.prototype.hasOwnProperty.call(state.entries, sessionId) &&
				Object.keys(state.entries).length >= MAX_GLOBAL_AUTH_CONNECTIONS
			) {
				return false;
			}
			state.entries[sessionId] = clientKey
				? { expiresAt: now + AUTH_SESSION_LEASE_MS, clientKey }
				: { expiresAt: now + AUTH_SESSION_LEASE_MS };
			await transaction.put(key, state);

			// Atomically release preauth lease for this session
			const preauthState = await transaction.get<ClientLeaseState>('preauth');
			if (preauthState && Object.prototype.hasOwnProperty.call(preauthState.entries, sessionId)) {
				delete preauthState.entries[sessionId];
				if (Object.keys(preauthState.entries).length === 0) {
					await deleteKeyIfSupported(transaction, 'preauth', { entries: {} });
				} else {
					await transaction.put('preauth', preauthState);
				}
			}
			return true;
		});
		if (allowed) {
			await this.scheduleCleanupAlarmIfNeeded();
		}
		return allowed;
	}

	private async renewSession(
		principal: string,
		sessionId: string,
		subscriptionIds: string[],
		clientKey?: string,
	): Promise<QuotaResponse> {
		const result = await this.state.storage.transaction(async (transaction) => {
			const now = Date.now();

			// Renew auth-session lease
			const authKey = 'auth-sessions';
			const authState = (await transaction.get<ClientLeaseState>(authKey)) ?? { entries: {} };
			let clientActive = 0;
			for (const [entry, raw] of Object.entries(authState.entries)) {
				const expiresAt = typeof raw === 'number' ? raw : raw.expiresAt;
				if (expiresAt <= now) {
					delete authState.entries[entry];
					continue;
				}
				if (
					clientKey &&
					entry !== sessionId &&
					typeof raw !== 'number' &&
					raw.clientKey === clientKey
				) {
					clientActive += 1;
				}
			}
			if (
				(clientKey && clientActive >= MAX_AUTH_CONNECTIONS_PER_CLIENT) ||
				(!Object.prototype.hasOwnProperty.call(authState.entries, sessionId) &&
					Object.keys(authState.entries).length >= MAX_GLOBAL_AUTH_CONNECTIONS)
			) {
				return { allowed: false, validSubscriptionIds: [] };
			}
			authState.entries[sessionId] = clientKey
				? { expiresAt: now + AUTH_SESSION_LEASE_MS, clientKey }
				: { expiresAt: now + AUTH_SESSION_LEASE_MS };
			await transaction.put(authKey, authState);

			// Renew subscription leases up to MAX_PRINCIPAL_SUBSCRIPTIONS
			const subKey = `subscriptions:${principal}`;
			const subState = (await transaction.get<LeaseState>(subKey)) ?? { entries: {} };
			for (const [entry, expiresAt] of Object.entries(subState.entries)) {
				if (expiresAt <= now) delete subState.entries[entry];
			}

			const validSubscriptionIds: string[] = [];
			const seenSubIds = new Set<string>();
			for (const subId of subscriptionIds) {
				if (typeof subId !== 'string' || !subId || seenSubIds.has(subId)) continue;
				seenSubIds.add(subId);
				const entry = `${sessionId}\0${subId}`;
				if (
					Object.prototype.hasOwnProperty.call(subState.entries, entry) ||
					Object.keys(subState.entries).length < MAX_PRINCIPAL_SUBSCRIPTIONS
				) {
					subState.entries[entry] = now + SUBSCRIPTION_LEASE_MS;
					validSubscriptionIds.push(subId);
				}
			}

			if (Object.keys(subState.entries).length === 0) {
				await deleteKeyIfSupported(transaction, subKey, { entries: {} });
			} else {
				await transaction.put(subKey, subState);
			}

			return { allowed: true, validSubscriptionIds };
		});
		if (result.allowed) {
			await this.scheduleCleanupAlarmIfNeeded();
		}
		return result;
	}

	private async reserveClientLease(
		key: 'preauth' | 'auth-sessions',
		sessionId: string,
		leaseMs: number,
		maxGlobal: number,
		maxPerClient: number,
		clientKey?: string,
	) {
		const allowed = await this.state.storage.transaction(async (transaction) => {
			const state = (await transaction.get<ClientLeaseState>(key)) ?? { entries: {} };
			const now = Date.now();
			let clientActive = 0;
			for (const [entry, raw] of Object.entries(state.entries)) {
				const expiresAt = typeof raw === 'number' ? raw : raw.expiresAt;
				if (expiresAt <= now) {
					delete state.entries[entry];
					continue;
				}
				if (
					clientKey &&
					entry !== sessionId &&
					typeof raw !== 'number' &&
					raw.clientKey === clientKey
				) {
					clientActive += 1;
				}
			}
			if (clientKey && clientActive >= maxPerClient) {
				return false;
			}
			if (
				!Object.prototype.hasOwnProperty.call(state.entries, sessionId) &&
				Object.keys(state.entries).length >= maxGlobal
			) {
				return false;
			}
			state.entries[sessionId] = clientKey
				? { expiresAt: now + leaseMs, clientKey }
				: { expiresAt: now + leaseMs };
			await transaction.put(key, state);
			return true;
		});
		if (allowed) {
			await this.scheduleCleanupAlarmIfNeeded();
		}
		return allowed;
	}

	private async releaseClientLease(key: 'preauth' | 'auth-sessions', sessionId: string) {
		return this.state.storage.transaction(async (transaction) => {
			const state = await transaction.get<ClientLeaseState>(key);
			if (!state) return true;
			const now = Date.now();
			delete state.entries[sessionId];
			for (const [entry, raw] of Object.entries(state.entries)) {
				const expiresAt = typeof raw === 'number' ? raw : raw.expiresAt;
				if (expiresAt <= now) delete state.entries[entry];
			}
			if (Object.keys(state.entries).length === 0) {
				await deleteKeyIfSupported(transaction, key, { entries: {} });
			} else {
				await transaction.put(key, state);
			}
			return true;
		});
	}
}
