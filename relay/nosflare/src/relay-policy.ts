import {
	MAX_CONTENT_LENGTH,
	MAX_EVENT_TAGS,
	MAX_MESSAGE_LENGTH,
	MAX_TAG_VALUE_LENGTH,
} from './config';
import type { NostrEvent } from './types';

export const REDSHIFT_GIFT_WRAP_KIND = 1059;
export const REDSHIFT_SECRET_KIND = 30078;
export const REDSHIFT_TYPE_TAG = 'redshift-secrets';
const PUBKEY = /^[0-9a-f]{64}$/;
const TEXT_ENCODER = new TextEncoder();
const MAX_TAG_ELEMENTS = 16;

export type PolicyDecision =
	| { allowed: true; principal: string }
	| { allowed: false; reason: string };

export function validateMessageByteLength(byteLength: number): boolean {
	return Number.isFinite(byteLength) && byteLength >= 0 && byteLength <= MAX_MESSAGE_LENGTH;
}

export function validateEventLimits(
	event: NostrEvent,
): { allowed: true } | { allowed: false; reason: string } {
	const contentBytes = TEXT_ENCODER.encode(event.content).byteLength;
	if (contentBytes > MAX_CONTENT_LENGTH) {
		return { allowed: false, reason: `event content exceeds ${MAX_CONTENT_LENGTH} bytes` };
	}
	if (!Array.isArray(event.tags) || event.tags.length > MAX_EVENT_TAGS) {
		return { allowed: false, reason: `event tags exceed limit of ${MAX_EVENT_TAGS}` };
	}
	if (event.kind === REDSHIFT_GIFT_WRAP_KIND && event.tags.length !== 2) {
		return { allowed: false, reason: 'Redshift Gift Wrap must contain only p and t tags' };
	}
	for (const tag of event.tags) {
		if (!Array.isArray(tag) || tag.length === 0 || tag.length > MAX_TAG_ELEMENTS) {
			return { allowed: false, reason: 'event tag structure exceeds limits' };
		}
		for (const part of tag) {
			if (typeof part !== 'string' || TEXT_ENCODER.encode(part).byteLength > MAX_TAG_VALUE_LENGTH) {
				return { allowed: false, reason: `event tag value exceeds ${MAX_TAG_VALUE_LENGTH} bytes` };
			}
		}
	}
	return { allowed: true };
}

export function getRedshiftRecipient(event: NostrEvent): string | null {
	if (event.kind !== REDSHIFT_GIFT_WRAP_KIND) return null;
	const recipientTags = event.tags.filter((tag) => tag[0] === 'p');
	const typeTags = event.tags.filter((tag) => tag[0] === 't' && tag[1] === REDSHIFT_TYPE_TAG);
	const recipient = recipientTags[0]?.[1];
	if (recipientTags.length !== 1 || !recipient || !PUBKEY.test(recipient)) return null;
	if (typeTags.length !== 1) return null;
	return recipient;
}

export function authorizeEventWrite(
	event: NostrEvent,
	authenticatedPrincipal: string | undefined,
): PolicyDecision {
	if (!authenticatedPrincipal) return { allowed: false, reason: 'authentication required' };
	if (event.kind === REDSHIFT_SECRET_KIND) {
		return { allowed: false, reason: 'plaintext secret events are not allowed' };
	}
	const limits = validateEventLimits(event);
	if (!limits.allowed) return limits;
	if (event.kind === REDSHIFT_GIFT_WRAP_KIND) {
		const recipient = getRedshiftRecipient(event);
		if (!recipient) return { allowed: false, reason: 'invalid Redshift recipient/type tags' };
		return recipient === authenticatedPrincipal
			? { allowed: true, principal: recipient }
			: { allowed: false, reason: 'Gift Wrap recipient does not match authenticated principal' };
	}
	return event.pubkey === authenticatedPrincipal
		? { allowed: true, principal: event.pubkey }
		: { allowed: false, reason: 'event author does not match authenticated principal' };
}

export function authorizeReadFilters(
	filters: unknown,
	authenticatedPrincipal: string | undefined,
): PolicyDecision {
	if (!authenticatedPrincipal) return { allowed: false, reason: 'authentication required' };
	if (!Array.isArray(filters) || filters.length === 0) {
		return { allowed: false, reason: 'at least one filter is required' };
	}
	for (const value of filters) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			return invalidReadFilterDecision();
		}
		const filter = value as Record<string, unknown>;
		if (
			!hasExactFilterValues(filter.kinds, [REDSHIFT_GIFT_WRAP_KIND]) ||
			!hasExactFilterValues(filter['#p'], [authenticatedPrincipal]) ||
			!hasExactFilterValues(filter['#t'], [REDSHIFT_TYPE_TAG])
		) {
			return invalidReadFilterDecision();
		}
	}
	return { allowed: true, principal: authenticatedPrincipal };
}

function hasExactFilterValues(value: unknown, expected: Array<string | number>): boolean {
	return (
		Array.isArray(value) &&
		value.length === expected.length &&
		value.every((item, index) => item === expected[index])
	);
}

function invalidReadFilterDecision(): PolicyDecision {
	return {
		allowed: false,
		reason: 'filters must target kind 1059, the authenticated #p, and #t redshift-secrets',
	};
}

export function normalizeAuthRelayUrl(value: string): string | null {
	try {
		const url = new URL(value);
		if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null;
		if (url.username || url.password || url.hash || url.search) return null;
		return url.href;
	} catch {
		return null;
	}
}
