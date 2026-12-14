import type { Event as NostrToolsEvent } from 'nostr-tools/core';
import { getEventHash, verifyEvent as verifyNostrSignature } from 'nostr-tools/pure';
import { HISTORY_LIMITS } from './history.js';
import type { NostrEvent } from './types.js';

export const MAX_RELAY_CONTENT_LENGTH = 2 * 1024 * 1024;
const MAX_TAG_BYTES = 64 * 1024;
const MAX_INVALID_EVENTS_PER_RELAY = 50;
const encoder = new TextEncoder();

export class RelayObservationLimitError extends Error {
	constructor() {
		super('Relay observation exceeds the fixed safety bound; current selection is blocked');
		this.name = 'RelayObservationLimitError';
	}
}

/**
 * Raised when a single untrusted relay event has a malformed shape (e.g.
 * invalid tag array or >16 elements in a tag) rather than exceeding byte or
 * event-count capacity. Individual malformed events can be skipped without
 * immediately quarantining an honest public relay.
 */
export class RelayEventShapeError extends Error {
	constructor(message = 'Relay event has invalid structure') {
		super(message);
		this.name = 'RelayEventShapeError';
	}
}

/** Cheap bounds before hashing, storing, or decrypting untrusted relay events. */
export function measureRelayEvent(event: NostrEvent) {
	if (typeof event.content !== 'string') {
		throw new RelayEventShapeError('Relay event content must be a string');
	}
	if (event.content.length > MAX_RELAY_CONTENT_LENGTH) {
		throw new RelayObservationLimitError();
	}
	if (!Array.isArray(event.tags) || event.tags.length > 256) {
		throw new RelayEventShapeError('Relay event tags must be an array of at most 256 entries');
	}
	let tagBytes = 0;
	for (const tag of event.tags) {
		if (!Array.isArray(tag) || tag.length > 16) {
			throw new RelayEventShapeError('Relay event tag must be an array of at most 16 elements');
		}
		for (const part of tag) {
			if (typeof part !== 'string') {
				throw new RelayEventShapeError('Relay event tag elements must be strings');
			}
			if (part.length > MAX_TAG_BYTES) {
				throw new RelayObservationLimitError();
			}
			tagBytes += encoder.encode(part).length;
			if (tagBytes > MAX_TAG_BYTES) throw new RelayObservationLimitError();
		}
	}
	return encoder.encode(event.content).length + tagBytes;
}

function defaultVerifyEvent(event: NostrEvent): boolean {
	if (
		typeof event.id !== 'string' ||
		typeof event.pubkey !== 'string' ||
		typeof event.sig !== 'string' ||
		typeof event.created_at !== 'number' ||
		typeof event.kind !== 'number' ||
		typeof event.content !== 'string' ||
		!Array.isArray(event.tags)
	) {
		return false;
	}
	try {
		const uncached: NostrToolsEvent = {
			id: event.id,
			pubkey: event.pubkey,
			created_at: event.created_at,
			kind: event.kind,
			tags: event.tags,
			content: event.content,
			sig: event.sig,
		};
		return event.id === getEventHash(uncached) && verifyNostrSignature(uncached);
	} catch {
		return false;
	}
}

/** Local aggregate limit: a relay's REQ limit is only a hint, not enforcement. */
export class RelayObservationBudget {
	private readonly seen = new Set<string>();
	private bytes = 0;
	private invalidEvents = 0;
	private exhausted = false;

	accept(event: NostrEvent) {
		if (this.exhausted) throw new RelayObservationLimitError();
		let bytes: number;
		try {
			bytes = measureRelayEvent(event);
		} catch (error) {
			if (error instanceof RelayEventShapeError) {
				this.invalidEvents++;
				if (this.invalidEvents >= MAX_INVALID_EVENTS_PER_RELAY) {
					this.exhausted = true;
					throw new RelayObservationLimitError();
				}
				return false;
			}
			this.exhausted = true;
			throw error;
		}

		try {
			if (this.seen.has(event.id)) return false;
			// Reaching the count cap cannot establish complete current state.
			if (
				this.seen.size + 1 >= HISTORY_LIMITS.maxObservedEvents ||
				this.bytes + bytes > HISTORY_LIMITS.maxCiphertextBytes
			) {
				throw new RelayObservationLimitError();
			}
			this.seen.add(event.id);
			this.bytes += bytes;
			return true;
		} catch (error) {
			this.exhausted = true;
			throw error;
		}
	}

	recordInvalid(): void {
		if (this.exhausted) throw new RelayObservationLimitError();
		this.invalidEvents++;
		if (this.invalidEvents >= MAX_INVALID_EVENTS_PER_RELAY) {
			this.exhausted = true;
			throw new RelayObservationLimitError();
		}
	}
}

export interface PerRelayObservationBudgetOptions {
	/**
	 * Verifier invoked before recording an event ID in cross-relay deduplication.
	 * Defaults to full Nostr event hash + Schnorr signature verification.
	 */
	verifyEvent?: (event: NostrEvent) => boolean;
	/** Aggregate ceiling on verified accepted events across non-quarantined relays. */
	maxAggregateEvents?: number;
	/** Aggregate ceiling on accepted bytes across non-quarantined relays. */
	maxAggregateBytes?: number;
}

/**
 * Per-relay isolated observation budget so a single flooded or hostile public
 * relay is quarantined without blocking healthy relays in the same pool.
 *
 * Cross-relay deduplication only records cryptographically verified event IDs,
 * preventing one malicious relay from suppressing authentic events delivered by
 * healthy relays.
 */
export class PerRelayObservationBudget {
	private readonly relayBudgets = new Map<string, RelayObservationBudget>();
	private readonly quarantined = new Set<string>();
	private readonly seen = new Set<string>();
	private readonly eventRelays = new Map<string, Set<string>>();
	private readonly relayEventIds = new Map<string, Set<string>>();
	private readonly eventBytes = new Map<string, number>();
	private aggregateBytes = 0;
	private readonly totalRelays: number;
	private readonly verifyEvent: (event: NostrEvent) => boolean;
	private readonly maxAggregateEvents: number;
	private readonly maxAggregateBytes: number;

	constructor(relays: readonly string[] = [], options: PerRelayObservationBudgetOptions = {}) {
		const unique = [...new Set(relays)];
		this.totalRelays = Math.max(1, unique.length);
		for (const relay of unique) {
			this.relayBudgets.set(relay, new RelayObservationBudget());
		}
		this.verifyEvent = options.verifyEvent ?? defaultVerifyEvent;
		const aggregateMultiplier = Math.min(this.totalRelays, 2);
		this.maxAggregateEvents =
			options.maxAggregateEvents ?? aggregateMultiplier * HISTORY_LIMITS.maxObservedEvents;
		this.maxAggregateBytes =
			options.maxAggregateBytes ?? aggregateMultiplier * HISTORY_LIMITS.maxCiphertextBytes;
	}

	isQuarantined(relay: string): boolean {
		return this.quarantined.has(relay);
	}

	getQuarantinedRelays(): string[] {
		return [...this.quarantined];
	}

	allQuarantined(): boolean {
		return this.quarantined.size >= this.totalRelays;
	}

	/** Return event IDs that were ONLY accepted from `relay` (for eviction on quarantine). */
	getExclusiveEventIds(relay: string): string[] {
		const ids = this.relayEventIds.get(relay);
		if (!ids) return [];
		const exclusive: string[] = [];
		for (const id of ids) {
			const sources = this.eventRelays.get(id);
			if (!sources || (sources.size === 1 && sources.has(relay))) {
				exclusive.push(id);
			}
		}
		return exclusive;
	}

	private quarantineRelay(relay: string): string[] {
		this.quarantined.add(relay);
		const evictedIds: string[] = [];
		const ids = this.relayEventIds.get(relay);
		if (ids) {
			for (const id of ids) {
				const sources = this.eventRelays.get(id);
				if (sources) {
					sources.delete(relay);
					if (sources.size === 0) {
						this.eventRelays.delete(id);
						this.seen.delete(id);
						const bytes = this.eventBytes.get(id) ?? 0;
						this.eventBytes.delete(id);
						this.aggregateBytes = Math.max(0, this.aggregateBytes - bytes);
						evictedIds.push(id);
					}
				}
			}
			this.relayEventIds.delete(relay);
		}
		return evictedIds;
	}

	acceptFromRelay(
		relay: string,
		event: NostrEvent,
	): { accepted: boolean; quarantined: boolean; evictedIds: string[] } {
		if (this.quarantined.has(relay)) {
			return { accepted: false, quarantined: true, evictedIds: [] };
		}
		let budget = this.relayBudgets.get(relay);
		if (!budget) {
			budget = new RelayObservationBudget();
			this.relayBudgets.set(relay, budget);
		}

		let bytes: number;
		try {
			bytes = measureRelayEvent(event);
		} catch (error) {
			if (error instanceof RelayEventShapeError) {
				try {
					budget.recordInvalid();
					return { accepted: false, quarantined: false, evictedIds: [] };
				} catch (limitError) {
					if (limitError instanceof RelayObservationLimitError) {
						const evictedIds = this.quarantineRelay(relay);
						if (this.allQuarantined()) throw limitError;
						return { accepted: false, quarantined: true, evictedIds };
					}
					throw limitError;
				}
			}
			if (error instanceof RelayObservationLimitError) {
				const evictedIds = this.quarantineRelay(relay);
				if (this.allQuarantined()) throw error;
				return { accepted: false, quarantined: true, evictedIds };
			}
			throw error;
		}

		// Verify before inserting into cross-relay deduplication so a malicious
		// relay cannot poison `this.seen` with forged events carrying legitimate IDs.
		if (!this.verifyEvent(event)) {
			try {
				budget.recordInvalid();
				return { accepted: false, quarantined: false, evictedIds: [] };
			} catch (limitError) {
				if (limitError instanceof RelayObservationLimitError) {
					const evictedIds = this.quarantineRelay(relay);
					if (this.allQuarantined()) throw limitError;
					return { accepted: false, quarantined: true, evictedIds };
				}
				throw limitError;
			}
		}

		try {
			if (!budget.accept(event)) {
				return { accepted: false, quarantined: false, evictedIds: [] };
			}
		} catch (error) {
			if (error instanceof RelayObservationLimitError) {
				const evictedIds = this.quarantineRelay(relay);
				if (this.allQuarantined()) {
					throw error;
				}
				return { accepted: false, quarantined: true, evictedIds };
			}
			throw error;
		}

		let perRelaySet = this.relayEventIds.get(relay);
		if (!perRelaySet) {
			perRelaySet = new Set<string>();
			this.relayEventIds.set(relay, perRelaySet);
		}
		perRelaySet.add(event.id);

		let sources = this.eventRelays.get(event.id);
		if (!sources) {
			sources = new Set<string>();
			this.eventRelays.set(event.id, sources);
		}
		sources.add(relay);

		if (this.seen.has(event.id)) {
			return { accepted: false, quarantined: false, evictedIds: [] };
		}

		if (
			this.seen.size + 1 >= this.maxAggregateEvents ||
			this.aggregateBytes + bytes > this.maxAggregateBytes
		) {
			throw new RelayObservationLimitError();
		}

		this.seen.add(event.id);
		this.eventBytes.set(event.id, bytes);
		this.aggregateBytes += bytes;
		return { accepted: true, quarantined: false, evictedIds: [] };
	}
}
