import {
	MAX_CONTENT_LENGTH,
	MAX_EVENT_TAGS,
	MAX_FILTERS_PER_REQ,
	MAX_FILTER_AUTHORS,
	MAX_FILTER_IDS,
	MAX_FILTER_LIMIT,
	MAX_MESSAGE_LENGTH,
	MAX_SUBSCRIPTION_BYTES,
	MAX_TAG_VALUE_LENGTH,
} from './config';
import type { NostrEvent, NostrFilter } from './types';

export const REDSHIFT_GIFT_WRAP_KIND = 1059;
export const REDSHIFT_SECRET_KIND = 30078;
export const REDSHIFT_TYPE_TAG = 'redshift-secrets';
const HEX_64 = /^[0-9a-f]{64}$/;
const TEXT_ENCODER = new TextEncoder();
const MAX_TAG_ELEMENTS = 16;
const ALLOWED_READ_FILTER_KEYS = new Set([
	'kinds',
	'#p',
	'#t',
	'since',
	'until',
	'limit',
	'ids',
	'authors',
]);

export type PolicyDecision =
	| { allowed: true; principal: string }
	| { allowed: false; reason: string };

export type SanitizedReadFiltersDecision =
	| { allowed: true; principal: string; filters: NostrFilter[]; serializedBytes: number }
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
	if (recipientTags.length !== 1 || !recipient || !HEX_64.test(recipient)) return null;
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

export function sanitizeReadFilters(
	filters: unknown,
	authenticatedPrincipal: string | undefined,
): SanitizedReadFiltersDecision {
	if (!authenticatedPrincipal) return { allowed: false, reason: 'authentication required' };
	if (!Array.isArray(filters) || filters.length === 0) {
		return { allowed: false, reason: 'at least one filter is required' };
	}
	if (filters.length > MAX_FILTERS_PER_REQ) {
		return {
			allowed: false,
			reason: `too many filters (max ${MAX_FILTERS_PER_REQ})`,
		};
	}

	const sanitizedFilters: NostrFilter[] = [];
	for (const value of filters) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			return invalidReadFilterDecision();
		}
		const filter = value as Record<string, unknown>;

		// Reject any unknown keys or extraneous #* tag filters
		for (const key of Object.keys(filter)) {
			if (!ALLOWED_READ_FILTER_KEYS.has(key)) {
				return {
					allowed: false,
					reason: `unsupported filter key: ${key}`,
				};
			}
		}

		if (
			!hasExactFilterValues(filter.kinds, [REDSHIFT_GIFT_WRAP_KIND]) ||
			!hasExactFilterValues(filter['#p'], [authenticatedPrincipal]) ||
			!hasExactFilterValues(filter['#t'], [REDSHIFT_TYPE_TAG])
		) {
			return invalidReadFilterDecision();
		}

		const sanitized: NostrFilter = {
			kinds: [REDSHIFT_GIFT_WRAP_KIND],
			'#p': [authenticatedPrincipal],
			'#t': [REDSHIFT_TYPE_TAG],
		};

		if (filter.ids !== undefined) {
			if (!Array.isArray(filter.ids) || filter.ids.length > MAX_FILTER_IDS) {
				return {
					allowed: false,
					reason: `invalid or oversized ids filter (max ${MAX_FILTER_IDS})`,
				};
			}
			const ids: string[] = [];
			for (const id of filter.ids) {
				if (typeof id !== 'string' || !HEX_64.test(id)) {
					return { allowed: false, reason: 'invalid event ID format in filter' };
				}
				ids.push(id);
			}
			sanitized.ids = ids;
		}

		if (filter.authors !== undefined) {
			if (!Array.isArray(filter.authors) || filter.authors.length > MAX_FILTER_AUTHORS) {
				return {
					allowed: false,
					reason: `invalid or oversized authors filter (max ${MAX_FILTER_AUTHORS})`,
				};
			}
			const authors: string[] = [];
			for (const author of filter.authors) {
				if (typeof author !== 'string' || !HEX_64.test(author)) {
					return { allowed: false, reason: 'invalid author pubkey format in filter' };
				}
				authors.push(author);
			}
			sanitized.authors = authors;
		}

		if (filter.since !== undefined) {
			if (
				typeof filter.since !== 'number' ||
				!Number.isSafeInteger(filter.since) ||
				filter.since < 0
			) {
				return { allowed: false, reason: 'invalid filter since value' };
			}
			sanitized.since = filter.since;
		}

		if (filter.until !== undefined) {
			if (
				typeof filter.until !== 'number' ||
				!Number.isSafeInteger(filter.until) ||
				filter.until < 0
			) {
				return { allowed: false, reason: 'invalid filter until value' };
			}
			sanitized.until = filter.until;
		}

		if (filter.limit !== undefined) {
			if (
				typeof filter.limit !== 'number' ||
				!Number.isSafeInteger(filter.limit) ||
				filter.limit < 1
			) {
				return {
					allowed: false,
					reason: 'filter limit must be a positive safe integer',
				};
			}
			sanitized.limit = Math.min(filter.limit, MAX_FILTER_LIMIT);
		} else {
			sanitized.limit = MAX_FILTER_LIMIT;
		}

		sanitizedFilters.push(sanitized);
	}

	const serializedBytes = TEXT_ENCODER.encode(JSON.stringify(sanitizedFilters)).byteLength;
	if (serializedBytes > MAX_SUBSCRIPTION_BYTES) {
		return {
			allowed: false,
			reason: `subscription filter payload exceeds ${MAX_SUBSCRIPTION_BYTES} bytes`,
		};
	}

	return {
		allowed: true,
		principal: authenticatedPrincipal,
		filters: sanitizedFilters,
		serializedBytes,
	};
}

export function authorizeReadFilters(
	filters: unknown,
	authenticatedPrincipal: string | undefined,
): PolicyDecision {
	const result = sanitizeReadFilters(filters, authenticatedPrincipal);
	if (!result.allowed) return result;
	return { allowed: true, principal: result.principal };
}

function hasExactFilterValues(value: unknown, expected: Array<string | number>): boolean {
	return (
		Array.isArray(value) &&
		value.length === expected.length &&
		value.every((item, index) => item === expected[index])
	);
}

function invalidReadFilterDecision(): { allowed: false; reason: string } {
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
