import { HISTORY_LIMITS } from './history.js';
import type { NostrEvent } from './types.js';

export const MAX_RELAY_CONTENT_LENGTH = 2 * 1024 * 1024;
const MAX_TAG_BYTES = 64 * 1024;
const encoder = new TextEncoder();

export class RelayObservationLimitError extends Error {
	constructor() {
		super('Relay observation exceeds the fixed safety bound; current selection is blocked');
		this.name = 'RelayObservationLimitError';
	}
}

/** Cheap bounds before hashing, storing, or decrypting untrusted relay events. */
export function measureRelayEvent(event: NostrEvent) {
	if (typeof event.content !== 'string' || event.content.length > MAX_RELAY_CONTENT_LENGTH) {
		throw new RelayObservationLimitError();
	}
	if (!Array.isArray(event.tags) || event.tags.length > 256) {
		throw new RelayObservationLimitError();
	}
	let tagBytes = 0;
	for (const tag of event.tags) {
		if (!Array.isArray(tag) || tag.length > 16) throw new RelayObservationLimitError();
		for (const part of tag) {
			if (typeof part !== 'string' || part.length > MAX_TAG_BYTES) {
				throw new RelayObservationLimitError();
			}
			tagBytes += encoder.encode(part).length;
			if (tagBytes > MAX_TAG_BYTES) throw new RelayObservationLimitError();
		}
	}
	return encoder.encode(event.content).length + tagBytes;
}

/** Local aggregate limit: a relay's REQ limit is only a hint, not enforcement. */
export class RelayObservationBudget {
	private readonly seen = new Set<string>();
	private bytes = 0;
	private exhausted = false;

	accept(event: NostrEvent) {
		if (this.exhausted) throw new RelayObservationLimitError();
		try {
			const bytes = measureRelayEvent(event);
			if (this.seen.has(event.id)) return false;
			// Reaching the count cap cannot establish complete current state.
			if (
				this.seen.size + 1 >= HISTORY_LIMITS.maxObservedEvents ||
				this.bytes + bytes > HISTORY_LIMITS.maxCiphertextBytes
			)
				throw new RelayObservationLimitError();
			this.seen.add(event.id);
			this.bytes += bytes;
			return true;
		} catch (error) {
			this.exhausted = true;
			throw error;
		}
	}
}

/**
 * Per-relay isolated observation budget so a single flooded or hostile public
 * relay is quarantined without blocking healthy relays in the same pool.
 */
export class PerRelayObservationBudget {
	private readonly relayBudgets = new Map<string, RelayObservationBudget>();
	private readonly quarantined = new Set<string>();
	private readonly seen = new Set<string>();
	private readonly totalRelays: number;

	constructor(relays: readonly string[] = []) {
		const unique = [...new Set(relays)];
		this.totalRelays = Math.max(1, unique.length);
		for (const relay of unique) {
			this.relayBudgets.set(relay, new RelayObservationBudget());
		}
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

	acceptFromRelay(relay: string, event: NostrEvent): { accepted: boolean; quarantined: boolean } {
		if (this.quarantined.has(relay)) {
			return { accepted: false, quarantined: true };
		}
		let budget = this.relayBudgets.get(relay);
		if (!budget) {
			budget = new RelayObservationBudget();
			this.relayBudgets.set(relay, budget);
		}
		try {
			if (!budget.accept(event)) {
				return { accepted: false, quarantined: false };
			}
		} catch (error) {
			if (error instanceof RelayObservationLimitError) {
				this.quarantined.add(relay);
				if (this.allQuarantined()) {
					throw error;
				}
				return { accepted: false, quarantined: true };
			}
			throw error;
		}
		if (this.seen.has(event.id)) {
			return { accepted: false, quarantined: false };
		}
		this.seen.add(event.id);
		return { accepted: true, quarantined: false };
	}
}
