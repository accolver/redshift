import { describe, expect, it } from 'bun:test';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import {
	HISTORY_LIMITS,
	type NostrEvent,
	PerRelayObservationBudget,
	RelayObservationBudget,
	RelayObservationLimitError,
} from '../src/index';

function makeSignedEvent(content = 'encrypted', tags: string[][] = []): NostrEvent {
	const key = generateSecretKey();
	const signed = finalizeEvent(
		{
			kind: 1059,
			created_at: 1,
			tags,
			content,
		},
		key,
	);
	return signed as NostrEvent;
}

const event: NostrEvent = {
	id: 'a'.repeat(64),
	pubkey: 'b'.repeat(64),
	sig: 'c'.repeat(128),
	created_at: 1,
	kind: 1059,
	tags: [],
	content: 'encrypted',
};

describe('local relay observation budget', () => {
	it('deduplicates across relays without consuming the observation count', () => {
		const budget = new RelayObservationBudget();
		expect(budget.accept(event)).toBe(true);
		for (let i = 0; i < HISTORY_LIMITS.maxObservedEvents; i++) {
			expect(budget.accept(event)).toBe(false);
		}
		expect(budget.accept({ ...event, id: 'd'.repeat(64) })).toBe(true);
	});

	it('accounts for UTF-8 and tags, and stays closed after aggregate overflow', () => {
		const budget = new RelayObservationBudget();
		const content = 'é'.repeat(1024 * 1024);
		for (let i = 0; i < 7; i++) {
			expect(
				budget.accept({ ...event, id: String(i), content, tags: [['t', 'redshift-secrets']] }),
			).toBe(true);
		}
		expect(() => budget.accept({ ...event, content, tags: [['t', 'redshift-secrets']] })).toThrow(
			'bound',
		);
		expect(() => budget.accept(event)).toThrow('bound');
	});

	it('skips a single structurally malformed event without permanently exhausting the budget (F-7b57abdffe)', () => {
		const budget = new RelayObservationBudget();
		const malformed: NostrEvent = {
			...event,
			id: 'e'.repeat(64),
			tags: [Array.from({ length: 17 }, (_, i) => `p${i}`)],
		};
		expect(budget.accept(malformed)).toBe(false);
		// Honest relay remains usable after skipping one malformed event
		expect(budget.accept(event)).toBe(true);
	});

	it('quarantines a single flooded relay while keeping healthy relays active', () => {
		const perRelay = new PerRelayObservationBudget(['wss://flood.test/', 'wss://healthy.test/']);
		const signedEvent = makeSignedEvent('encrypted');
		const oversizedContent = 'x'.repeat(3 * 1024 * 1024);
		const floodRes = perRelay.acceptFromRelay('wss://flood.test/', {
			...signedEvent,
			id: '1'.repeat(64),
			content: oversizedContent,
		});
		expect(floodRes.accepted).toBe(false);
		expect(floodRes.quarantined).toBe(true);
		expect(perRelay.isQuarantined('wss://flood.test/')).toBe(true);
		expect(perRelay.allQuarantined()).toBe(false);

		const healthyRes = perRelay.acceptFromRelay('wss://healthy.test/', signedEvent);
		expect(healthyRes.accepted).toBe(true);
		expect(healthyRes.quarantined).toBe(false);
		// Cross-relay dedupe does not accept the same verified ID twice
		expect(perRelay.acceptFromRelay('wss://healthy.test/', signedEvent).accepted).toBe(false);
	});

	it('never lets a forged event from a malicious relay poison cross-relay deduplication (F-55a24e5e00)', () => {
		const perRelay = new PerRelayObservationBudget(['wss://evil.test/', 'wss://healthy.test/']);
		const authentic = makeSignedEvent('real-secret-ciphertext');
		const forged: NostrEvent = {
			...authentic,
			sig: '0'.repeat(128),
		};

		const evilRes = perRelay.acceptFromRelay('wss://evil.test/', forged);
		expect(evilRes.accepted).toBe(false);

		// Authentic event with the same ID from a healthy relay MUST still be accepted
		const healthyRes = perRelay.acceptFromRelay('wss://healthy.test/', authentic);
		expect(healthyRes.accepted).toBe(true);
		expect(healthyRes.quarantined).toBe(false);
	});

	it('returns evicted exclusive event IDs when quarantining a flooded relay', () => {
		const perRelay = new PerRelayObservationBudget(['wss://flood.test/', 'wss://healthy.test/']);
		const junk1 = makeSignedEvent('junk-1');
		const shared = makeSignedEvent('shared-event');
		expect(perRelay.acceptFromRelay('wss://flood.test/', junk1).accepted).toBe(true);
		expect(perRelay.acceptFromRelay('wss://flood.test/', shared).accepted).toBe(true);
		expect(perRelay.acceptFromRelay('wss://healthy.test/', shared).accepted).toBe(false);

		const floodRes = perRelay.acceptFromRelay('wss://flood.test/', {
			...junk1,
			id: '9'.repeat(64),
			content: 'x'.repeat(3 * 1024 * 1024),
		});
		expect(floodRes.quarantined).toBe(true);
		// Only junk1 (exclusive to flood.test) is evicted; shared (also seen on healthy.test) is kept
		expect(floodRes.evictedIds).toEqual([junk1.id]);
	});

	it('enforces an aggregate pool cap across colluding relays (X-d9f0c3d3da)', () => {
		const relays = ['wss://r1.test/', 'wss://r2.test/', 'wss://r3.test/', 'wss://r4.test/'];
		const perRelay = new PerRelayObservationBudget(relays, {
			maxAggregateEvents: 4,
			verifyEvent: () => true,
		});
		expect(perRelay.acceptFromRelay(relays[0]!, { ...event, id: '1'.repeat(64) }).accepted).toBe(
			true,
		);
		expect(perRelay.acceptFromRelay(relays[1]!, { ...event, id: '2'.repeat(64) }).accepted).toBe(
			true,
		);
		expect(perRelay.acceptFromRelay(relays[2]!, { ...event, id: '3'.repeat(64) }).accepted).toBe(
			true,
		);
		expect(() => perRelay.acceptFromRelay(relays[3]!, { ...event, id: '4'.repeat(64) })).toThrow(
			RelayObservationLimitError,
		);
	});

	it('fails closed with RelayObservationLimitError once every configured relay is quarantined', () => {
		const perRelay = new PerRelayObservationBudget(['wss://only.test/']);
		const oversizedContent = 'x'.repeat(3 * 1024 * 1024);
		expect(() =>
			perRelay.acceptFromRelay('wss://only.test/', {
				...event,
				id: '2'.repeat(64),
				content: oversizedContent,
			}),
		).toThrow(RelayObservationLimitError);
		expect(perRelay.allQuarantined()).toBe(true);
	});
});
