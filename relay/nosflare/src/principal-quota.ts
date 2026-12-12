import { RateLimiter, type RateLimiterConfig } from './types';

const MAX_TRACKED_PRINCIPALS = 2048;
const IDLE_LIMITER_TTL_MS = 10 * 60 * 1000;

interface TrackedLimiter {
	limiter: RateLimiter;
	lastUsedAt: number;
}

export class PrincipalQuotaRegistry {
	private readonly publishLimiters = new Map<string, TrackedLimiter>();
	private readonly requestLimiters = new Map<string, TrackedLimiter>();
	private readonly subscriptions = new Map<string, Set<string>>();

	constructor(
		private readonly publishConfig: RateLimiterConfig,
		private readonly requestConfig: RateLimiterConfig,
		private readonly maxSubscriptions: number,
	) {}

	consumePublish(principal: string) {
		return this.getLimiter(this.publishLimiters, principal, this.publishConfig).removeToken();
	}

	consumeRequest(principal: string) {
		return this.getLimiter(this.requestLimiters, principal, this.requestConfig).removeToken();
	}

	reserveSubscription(principal: string, sessionId: string, subscriptionId: string) {
		const key = `${sessionId}\0${subscriptionId}`;
		const active = this.subscriptions.get(principal) ?? new Set<string>();
		if (active.has(key)) return true;
		if (active.size >= this.maxSubscriptions) return false;
		active.add(key);
		this.subscriptions.set(principal, active);
		return true;
	}

	releaseSubscription(principal: string, sessionId: string, subscriptionId: string) {
		const active = this.subscriptions.get(principal);
		if (!active) return;
		active.delete(`${sessionId}\0${subscriptionId}`);
		if (active.size === 0) this.subscriptions.delete(principal);
	}

	releaseSession(sessionId: string) {
		const prefix = `${sessionId}\0`;
		for (const [principal, active] of this.subscriptions) {
			for (const key of active) {
				if (key.startsWith(prefix)) active.delete(key);
			}
			if (active.size === 0) this.subscriptions.delete(principal);
		}
	}

	private getLimiter(
		limiters: Map<string, TrackedLimiter>,
		principal: string,
		config: RateLimiterConfig,
	) {
		const now = Date.now();
		const existing = limiters.get(principal);
		if (existing) {
			existing.lastUsedAt = now;
			// Refresh insertion order for LRU eviction.
			limiters.delete(principal);
			limiters.set(principal, existing);
			return existing.limiter;
		}
		if (limiters.size >= MAX_TRACKED_PRINCIPALS) {
			const cutoff = now - IDLE_LIMITER_TTL_MS;
			for (const [key, entry] of limiters) {
				if (entry.lastUsedAt < cutoff) limiters.delete(key);
			}
			while (limiters.size >= MAX_TRACKED_PRINCIPALS) {
				const oldest = limiters.keys().next().value;
				if (oldest === undefined) break;
				limiters.delete(oldest);
			}
		}
		const entry: TrackedLimiter = {
			limiter: new RateLimiter(config.rate, config.capacity),
			lastUsedAt: now,
		};
		limiters.set(principal, entry);
		return entry.limiter;
	}
}
