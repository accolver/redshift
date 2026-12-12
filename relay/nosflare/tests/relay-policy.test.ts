import { describe, expect, it } from 'bun:test';
import { MAX_CONTENT_LENGTH, MAX_MESSAGE_LENGTH } from '../src/config';
import {
	authorizeEventWrite,
	authorizeReadFilters,
	getRedshiftRecipient,
	normalizeAuthRelayUrl,
	validateEventLimits,
	validateMessageByteLength,
} from '../src/relay-policy';
import type { NostrEvent, NostrFilter } from '../src/types';

const principal = 'a'.repeat(64);
const other = 'b'.repeat(64);

function event(tags: string[][], kind = 1059, pubkey = other): NostrEvent {
	return {
		id: 'c'.repeat(64),
		pubkey,
		created_at: 1,
		kind,
		tags,
		content: 'ciphertext',
		sig: 'd'.repeat(128),
	};
}

const scopedFilter = (): NostrFilter => ({
	kinds: [1059],
	'#p': [principal],
	'#t': ['redshift-secrets'],
});

describe('managed relay policy', () => {
	it('uses the sole typed Gift Wrap recipient as the account principal', () => {
		const giftWrap = event([
			['p', principal],
			['t', 'redshift-secrets'],
		]);
		expect(getRedshiftRecipient(giftWrap)).toBe(principal);
		expect(authorizeEventWrite(giftWrap, principal)).toEqual({
			allowed: true,
			principal,
		});
	});

	it('rejects missing, duplicate, malformed, and cross-recipient Gift Wraps', () => {
		const tagSets = [
			[['t', 'redshift-secrets']],
			[
				['p', principal],
				['p', principal],
				['t', 'redshift-secrets'],
			],
			[
				['p', 'bad'],
				['t', 'redshift-secrets'],
			],
			[['p', principal]],
			[
				['p', other],
				['t', 'redshift-secrets'],
			],
		];
		for (const tags of tagSets) {
			expect(authorizeEventWrite(event(tags), principal).allowed).toBe(false);
		}
	});

	it('rejects direct plaintext secret events', () => {
		expect(authorizeEventWrite(event([], 30078, principal), principal).allowed).toBe(false);
	});

	it('requires every read filter to scope kind, principal, and type', () => {
		expect(authorizeReadFilters([scopedFilter()], principal).allowed).toBe(true);
		for (const filter of [
			{},
			{ ...scopedFilter(), kinds: [1059, 1] },
			{ ...scopedFilter(), '#p': [other] },
			{ ...scopedFilter(), '#t': ['other'] },
		]) {
			expect(authorizeReadFilters([filter], principal).allowed).toBe(false);
		}
	});

	it('fails closed instead of throwing for structurally invalid read filters', () => {
		for (const filters of [
			[null],
			[[]],
			['filter'],
			[{ kinds: '1059', '#p': [principal], '#t': ['redshift-secrets'] }],
			[{ kinds: [1059], '#p': principal, '#t': ['redshift-secrets'] }],
		]) {
			expect(() =>
				authorizeReadFilters(filters as unknown as NostrFilter[], principal),
			).not.toThrow();
			expect(authorizeReadFilters(filters as unknown as NostrFilter[], principal).allowed).toBe(
				false,
			);
		}
	});

	it('normalizes exact AUTH relay URLs and rejects ambiguous forms', () => {
		expect(normalizeAuthRelayUrl('wss://relay.example/path')).toBe('wss://relay.example/path');
		expect(normalizeAuthRelayUrl('https://relay.example')).toBeNull();
		expect(normalizeAuthRelayUrl('wss://user:pass@relay.example')).toBeNull();
		expect(normalizeAuthRelayUrl('wss://relay.example/?query=x')).toBeNull();
	});

	it('enforces declared message, content, and tag limits on Gift Wrap writes', () => {
		expect(validateMessageByteLength(MAX_MESSAGE_LENGTH)).toBe(true);
		expect(validateMessageByteLength(MAX_MESSAGE_LENGTH + 1)).toBe(false);

		const oversizedContent = {
			...event([
				['p', principal],
				['t', 'redshift-secrets'],
			]),
			content: 'x'.repeat(MAX_CONTENT_LENGTH + 1),
		};
		expect(validateEventLimits(oversizedContent).allowed).toBe(false);
		expect(authorizeEventWrite(oversizedContent, principal).allowed).toBe(false);

		const extraTagEvent = event([
			['p', principal],
			['t', 'redshift-secrets'],
			['x', 'extra'],
		]);
		expect(authorizeEventWrite(extraTagEvent, principal).allowed).toBe(false);
	});
});
