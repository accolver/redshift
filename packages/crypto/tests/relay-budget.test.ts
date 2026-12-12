import { describe, expect, it } from 'bun:test';
import {
	HISTORY_LIMITS,
	type NostrEvent,
	PerRelayObservationBudget,
	RelayObservationBudget,
	RelayObservationLimitError,
} from '../src/index';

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

	it('quarantines a single flooded relay while keeping healthy relays active', () => {
		const perRelay = new PerRelayObservationBudget(['wss://flood.test/', 'wss://healthy.test/']);
		const oversizedContent = 'x'.repeat(3 * 1024 * 1024);
		const floodRes = perRelay.acceptFromRelay('wss://flood.test/', {
			...event,
			id: '1'.repeat(64),
			content: oversizedContent,
		});
		expect(floodRes.accepted).toBe(false);
		expect(floodRes.quarantined).toBe(true);
		expect(perRelay.isQuarantined('wss://flood.test/')).toBe(true);
		expect(perRelay.allQuarantined()).toBe(false);

		const healthyRes = perRelay.acceptFromRelay('wss://healthy.test/', event);
		expect(healthyRes.accepted).toBe(true);
		expect(healthyRes.quarantined).toBe(false);
		// Cross-relay dedupe does not accept the same ID twice
		expect(perRelay.acceptFromRelay('wss://healthy.test/', event).accepted).toBe(false);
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
