// @vitest-environment jsdom

import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { wrapSecrets } from '@redshift/crypto';
import { concat, NEVER, Observable, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPublish, mockRequest, mockEvents } = vi.hoisted(() => ({
	mockPublish: vi.fn(),
	mockRequest: vi.fn(),
	mockEvents: [] as NostrEvent[],
}));

vi.mock('applesauce-core', () => ({
	EventStore: class MockEventStore {
		add(event: NostrEvent) {
			if (!mockEvents.some(({ id }) => id === event.id)) mockEvents.push(event);
		}
		removeByFilters() {
			const removed = mockEvents.length;
			mockEvents.length = 0;
			return removed;
		}
		database = { getByFilters: () => mockEvents };
	},
}));

vi.mock('applesauce-relay', () => ({
	RelayPool: class MockRelayPool {
		publish = mockPublish;
		request = mockRequest;
		subscription = vi.fn().mockReturnValue({
			pipe: vi
				.fn()
				.mockReturnValue({ subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) }),
		});
		relay = vi.fn();
	},
	onlyEvents: vi.fn().mockReturnValue((value: unknown) => value),
}));

vi.mock('$lib/rate-limiter', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/rate-limiter')>();
	return {
		...actual,
		RateLimiter: class MockRateLimiter {
			waitForSlot = vi.fn().mockResolvedValue(undefined);
			reset = vi.fn();
		},
		withPublishBackoff: vi
			.fn()
			.mockImplementation(async (operation: () => Promise<void>) => operation()),
	};
});

import {
	disconnect,
	isRelayIngestionHalted,
	publishEvent,
	refreshRedshiftEvents,
	retryPublication,
} from '$lib/stores/nostr.svelte';
import {
	clearPublicationRecovery,
	getPublicationRecoveryRecord,
	getPublicationRecoveryState,
} from '$lib/stores/publication-recovery.svelte';

const privateKey = generateSecretKey();
const ownerPubkey = getPublicKey(privateKey);
const relays = [
	'wss://accepted-one.test/',
	'wss://accepted-two.test/',
	'wss://accepted-three.test/',
	'wss://rejected.test/',
	'wss://offline.test/',
];

function signedEvent() {
	return wrapSecrets({ KEY: 'value' }, privateKey, 'project|dev').event as NostrEvent;
}

beforeEach(() => {
	mockEvents.length = 0;
	mockRequest.mockReset();
	mockPublish.mockReset().mockImplementation(async ([relay]: string[]) => {
		if (relay === 'wss://rejected.test/')
			return [{ ok: false, from: relay, message: 'restricted: policy' }];
		if (relay === 'wss://offline.test/') return [{ ok: false, from: relay, message: 'timeout' }];
		return [{ ok: true, from: relay }];
	});
	sessionStorage.clear();
	clearPublicationRecovery();
});

afterEach(() => {
	disconnect();
	vi.useRealTimers();
	vi.clearAllMocks();
});

describe('Nostr publication recovery', () => {
	it('does not insert a late history response after logout', async () => {
		let complete!: () => void;
		let markSubscribed!: () => void;
		const subscribed = new Promise<void>((resolve) => {
			markSubscribed = resolve;
		});
		const event = signedEvent();
		mockRequest.mockReturnValue(
			new Observable<NostrEvent>((subscriber) => {
				complete = () => {
					subscriber.next(event);
					subscriber.complete();
				};
				markSubscribed();
			}),
		);
		const pending = refreshRedshiftEvents(ownerPubkey);
		const assertion = expect(pending).rejects.toThrow('session');
		// Wait for actual subscription readiness, not a runtime-specific microtask count.
		await subscribed;
		disconnect();
		complete();
		await assertion;
		expect(mockEvents).toEqual([]);
	});

	it('aborts a bounded history refresh at a total deadline when EOSE never arrives', async () => {
		vi.useFakeTimers();
		const event = signedEvent();
		mockRequest.mockReturnValue(concat(of(event), NEVER));
		const pending = refreshRedshiftEvents(ownerPubkey);
		const assertion = expect(pending).rejects.toThrow('timed out before completion');
		await vi.advanceTimersByTimeAsync(10_001);
		await assertion;
		expect(mockEvents).toEqual([]);
	});

	it('records five classified relay outcomes after degraded quorum success', async () => {
		const event = signedEvent();
		const report = await publishEvent(event, relays, { ownerPubkey, project: 'project' });
		expect(report.accepted).toEqual(relays.slice(0, 3));
		expect(report.outcomes.map(({ state }) => state)).toEqual([
			'accepted',
			'accepted',
			'accepted',
			'rejected',
			'unavailable',
		]);
		expect(getPublicationRecoveryRecord(event.id)?.event.id).toBe(event.id);
		expect(mockEvents.map(({ id }) => id)).toEqual([event.id]);
	});

	it('retries the exact event only to unavailable relays and retains rejection', async () => {
		const event = signedEvent();
		await publishEvent(event, relays, { ownerPubkey, project: 'project' });
		mockPublish.mockClear();
		mockPublish.mockImplementation(async ([relay]: string[]) => [{ ok: true, from: relay }]);
		const merged = await retryPublication(event.id);
		expect(mockPublish).toHaveBeenCalledTimes(1);
		expect(mockPublish.mock.calls[0]?.[0]).toEqual(['wss://offline.test/']);
		expect(mockPublish.mock.calls[0]?.[1]).toEqual(JSON.parse(JSON.stringify(event)));
		expect(merged.outcomes.map(({ state }) => state)).toEqual([
			'accepted',
			'accepted',
			'accepted',
			'rejected',
			'accepted',
		]);
		expect(getPublicationRecoveryRecord(event.id)?.report.outcomes[3]?.state).toBe('rejected');
		expect(mockEvents).toHaveLength(1);
	});

	it('does not persist public project metadata as encrypted secret recovery', async () => {
		const metadata = finalizeEvent(
			{
				kind: 30078,
				created_at: Math.floor(Date.now() / 1000),
				tags: [['d', 'project:test']],
				content: JSON.stringify({ type: 'project', displayName: 'Public metadata' }),
			},
			privateKey,
		);
		await publishEvent(metadata, relays, { ownerPubkey, project: 'project' });
		expect(getPublicationRecoveryRecord(metadata.id)).toBeUndefined();
		expect(sessionStorage.getItem('redshift_publication_recovery_v1')).toBeNull();
	});

	it('clears persisted recovery on disconnect', async () => {
		const event = signedEvent();
		await publishEvent(event, relays, { ownerPubkey });
		disconnect();
		expect(getPublicationRecoveryRecord(event.id)).toBeUndefined();
		expect(sessionStorage.length).toBe(0);
	});

	it('isolates a flooded relay during refreshRedshiftEvents without halting the live session (F-8b21787e7c, F-e2ee5cb68e)', async () => {
		const floodedEvent = signedEvent();
		const honestEvent = signedEvent();
		const forgedHonest: NostrEvent = {
			...honestEvent,
			content: 'forged',
			sig: '0'.repeat(128),
		};
		const oversized: NostrEvent = {
			...floodedEvent,
			id: '7'.repeat(64),
			content: 'x'.repeat(2 * 1024 * 1024 + 1),
		};

		let callCount = 0;
		mockRequest.mockImplementation(() => {
			callCount++;
			if (callCount === 1) {
				// First relay sends forged honest event, its own event, then trips budget with oversized payload
				return of(forgedHonest, floodedEvent, oversized);
			}
			// Healthy relay delivers authentic honestEvent
			return of(honestEvent);
		});

		const summary = await refreshRedshiftEvents(ownerPubkey);
		expect(summary.observedEvents).toBe(1);
		expect(isRelayIngestionHalted()).toBe(false);
		expect(mockEvents.map((e) => e.id)).toEqual([honestEvent.id]);
	});

	it('aborts in-flight publishEvent and retryPublication on disconnect without mutating recovery error or EventStore (X-5b84f58765)', async () => {
		const event = signedEvent();
		await publishEvent(event, relays, { ownerPubkey, project: 'project' });
		mockEvents.length = 0;

		let resolveRetry!: (value: Array<{ ok: boolean; from: string }>) => void;
		mockPublish.mockReset().mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveRetry = resolve;
				}),
		);

		const pendingRetry = retryPublication(event.id);
		// Wait for publish to be invoked
		await vi.waitFor(() => expect(mockPublish).toHaveBeenCalledTimes(1));
		// User disconnects while retry is in flight
		disconnect();
		resolveRetry([{ ok: true, from: 'wss://offline.test/' }]);

		await expect(pendingRetry).rejects.toThrow('session ended');
		// Recovery panel error must remain clean and eventStore must not get User A's event
		expect(getPublicationRecoveryState().error).toBeNull();
		expect(getPublicationRecoveryState().retryingEventIds.size).toBe(0);
		expect(mockEvents).toEqual([]);
	});
});
