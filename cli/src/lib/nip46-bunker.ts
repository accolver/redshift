/**
 * Minimal NIP-46 bunker request handler for the Redshift prototype.
 *
 * This module is intentionally protocol-focused and transport-agnostic so it can
 * be tested without relays. Relay subscription/publishing is a thin shell around
 * this handler.
 *
 * L4: Integration-Contractor - NIP-46 request/response contract
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { MAX_NIP44_CIPHERTEXT_LENGTH, validateNip44CiphertextStructure } from '@redshift/crypto';
import { ResilientSimplePool } from '@redshift/rate-limiter';
import { nip44 } from 'nostr-tools';
import type { Event, EventTemplate } from 'nostr-tools/core';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';

export const NIP46_KIND = 24133;
export const MAX_NIP46_PARAM_BYTES = MAX_NIP44_CIPHERTEXT_LENGTH;
export const MAX_NIP46_REQUESTS_PER_MINUTE = 120;
export const MAX_NIP46_UNAUTH_REQUESTS_PER_MINUTE = 20;
export const MAX_NIP46_GLOBAL_UNAUTH_PER_MINUTE = 60;
export const MAX_NIP46_EVENT_AGE_SECONDS = 600;
export const MAX_NIP46_EVENT_CONTENT_BYTES = MAX_NIP44_CIPHERTEXT_LENGTH;
export const DEFAULT_NIP46_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NIP46_TAGS = 16;
const MAX_NIP46_TAG_ELEMENTS = 8;
const MAX_NIP46_TAG_VALUE_BYTES = 1024;
const MAX_NIP46_INVALID_EVENTS_PER_RELAY = 50;
const MAX_NIP46_CONCURRENCY = 4;
const MAX_NIP46_QUEUE = 64;
const MAX_NIP46_UNAUTH_CONCURRENCY = 2;
const MAX_NIP46_UNAUTH_QUEUE = 16;
const MAX_TRACKED_CLIENTS = 1024;
const MAX_REPLAY_ENTRIES = 4096;
const REPLAY_TTL_MS = 10 * 60 * 1000;
const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/;
const TEXT_ENCODER = new TextEncoder();

function safeCompareSecret(provided: string | undefined, expected: string): boolean {
	if (typeof provided !== 'string') return false;
	const a = createHash('sha256').update(provided, 'utf8').digest();
	const b = createHash('sha256').update(expected, 'utf8').digest();
	return timingSafeEqual(a, b);
}

export type Nip46Method =
	| 'connect'
	| 'logout'
	| 'get_public_key'
	| 'sign_event'
	| 'nip44_encrypt'
	| 'nip44_decrypt'
	| 'ping'
	| 'switch_relays';

export interface Nip46Request {
	id: string;
	method: string;
	params: string[];
}

export interface Nip46Response {
	id: string;
	result?: string;
	error?: string;
}

export interface Nip46BunkerService {
	close(): Promise<void>;
}

export interface Nip46RelayPool {
	subscribeMany(
		relays: string[],
		filter: { kinds: number[]; '#p': string[] },
		handlers: { onevent: (event: Event) => void | Promise<void> },
	): { close(): void };
	publish(relays: string[], event: Event): Promise<unknown>[];
	close(relays: string[]): void;
	destroy?(): void;
}

export interface Nip46BunkerHandlerOptions {
	/** Transport key used to encrypt/decrypt NIP-46 request events. */
	signerSecretKey: Uint8Array;
	/** Identity key used for Redshift signing/NIP-44 operations. */
	userSecretKey: Uint8Array;
	/** Relays the signer wants clients to use after connection. */
	relays: string[];
	/** Required one-time pairing secret for prototype authorization. */
	secret: string;
	/** Event kinds the prototype is allowed to sign. Defaults to Redshift secret kinds. */
	allowedSignEventKinds?: number[];
	/** Injectable relay pool for tests. Defaults to resilient NIP-46 transport. */
	relayPool?: Nip46RelayPool;
	/** Bounded session lifetime in milliseconds. Defaults to 24 hours. */
	sessionTtlMs?: number;
	/** Injectable clock in ms for deterministic TTL/rate-limit tests. */
	now?: () => number;
}

export interface Nip46BunkerHandler {
	getSignerPublicKey(): string;
	getUserPublicKey(): string;
	isSessionActive(clientPubkey: string): boolean;
	isPaired(): boolean;
	getPairedClient(): string | null;
	revokeSession(clientPubkey: string): boolean;
	revokeAllSessions(): void;
	handleRequest(clientPubkey: string, request: Nip46Request): Promise<Nip46Response>;
}

const SUPPORTED_METHODS = new Set<Nip46Method>([
	'connect',
	'logout',
	'get_public_key',
	'sign_event',
	'nip44_encrypt',
	'nip44_decrypt',
	'ping',
	'switch_relays',
]);

function isSupportedMethod(method: string): method is Nip46Method {
	return SUPPORTED_METHODS.has(method as Nip46Method);
}

export function validateNip46TransportEvent(
	event: Event,
	signerPubkey: string,
	now = Math.floor(Date.now() / 1000),
) {
	if (!event || typeof event !== 'object') return 'invalid NIP-46 event';
	if (typeof event.id !== 'string' || !HEX_PUBKEY_RE.test(event.id)) {
		return 'invalid NIP-46 event id';
	}
	if (typeof event.pubkey !== 'string' || !HEX_PUBKEY_RE.test(event.pubkey)) {
		return 'invalid NIP-46 sender pubkey';
	}
	if (typeof event.sig !== 'string' || !/^[0-9a-f]{128}$/.test(event.sig)) {
		return 'invalid NIP-46 event signature format';
	}
	if (event.kind !== NIP46_KIND) return 'invalid NIP-46 event kind';
	if (!Number.isSafeInteger(event.created_at)) return 'invalid NIP-46 event timestamp';
	if (Math.abs(now - event.created_at) > MAX_NIP46_EVENT_AGE_SECONDS) return 'stale NIP-46 event';
	if (typeof event.content !== 'string') return 'invalid NIP-46 event content';
	if (TEXT_ENCODER.encode(event.content).length > MAX_NIP46_EVENT_CONTENT_BYTES) {
		return 'oversized NIP-46 event';
	}
	if (!Array.isArray(event.tags) || event.tags.length > MAX_NIP46_TAGS) {
		return 'NIP-46 event tags exceed bounds';
	}
	const recipients: string[] = [];
	for (const tag of event.tags) {
		if (!Array.isArray(tag) || tag.length > MAX_NIP46_TAG_ELEMENTS) {
			return 'NIP-46 event tag exceeds element bounds';
		}
		for (const item of tag) {
			if (
				typeof item !== 'string' ||
				TEXT_ENCODER.encode(item).length > MAX_NIP46_TAG_VALUE_BYTES
			) {
				return 'NIP-46 event tag value exceeds bounds';
			}
		}
		if (tag[0] === 'p') {
			recipients.push(tag[1] ?? '');
		}
	}
	if (recipients.length !== 1 || recipients[0] !== signerPubkey) {
		return 'invalid NIP-46 recipient';
	}
	try {
		validateNip44CiphertextStructure(event.content);
	} catch {
		return 'invalid NIP-44 ciphertext';
	}
	return null;
}

class BoundedTaskQueue {
	private active = 0;
	private accepting = true;
	private drainPromise: Promise<void> | null = null;
	private resolveDrain: (() => void) | null = null;
	private readonly pending: Array<{
		task: () => Promise<void>;
		resolve: () => void;
		reject: (error: unknown) => void;
	}> = [];

	constructor(
		private readonly concurrency: number,
		private readonly maxQueued: number,
	) {}

	run(task: () => Promise<void>) {
		if (!this.accepting) return Promise.reject(new Error('NIP-46 request queue is closed'));
		if (this.active < this.concurrency) return this.start(task);
		if (this.pending.length >= this.maxQueued) {
			return Promise.reject(new Error('NIP-46 request queue is full'));
		}
		return new Promise<void>((resolve, reject) => {
			this.pending.push({ task, resolve, reject });
		});
	}

	async close(): Promise<void> {
		if (this.accepting) {
			this.accepting = false;
			const error = new Error('NIP-46 request queue is closed');
			for (const pending of this.pending.splice(0)) pending.reject(error);
		}
		if (this.active === 0) return;
		if (!this.drainPromise) {
			this.drainPromise = new Promise<void>((resolve) => {
				this.resolveDrain = resolve;
			});
		}
		await this.drainPromise;
	}

	private async start(task: () => Promise<void>) {
		this.active++;
		try {
			await task();
		} finally {
			this.active--;
			const next = this.accepting ? this.pending.shift() : undefined;
			if (next) void this.start(next.task).then(next.resolve, next.reject);
			if (this.active === 0) {
				this.resolveDrain?.();
				this.resolveDrain = null;
			}
		}
	}
}

function validateSecretKey(key: Uint8Array, name: string): void {
	if (!(key instanceof Uint8Array) || key.length !== 32) {
		throw new Error(`${name} must be a 32-byte Uint8Array`);
	}
}

export function encryptNip46Message(
	secretKey: Uint8Array,
	recipientPubkey: string,
	message: Nip46Request | Nip46Response,
): string {
	validateSecretKey(secretKey, 'secretKey');
	const conversationKey = nip44.v2.utils.getConversationKey(secretKey, recipientPubkey);
	return nip44.v2.encrypt(JSON.stringify(message), conversationKey);
}

export function decryptNip46Message(
	secretKey: Uint8Array,
	senderPubkey: string,
	content: string,
): Nip46Request | Nip46Response {
	validateSecretKey(secretKey, 'secretKey');
	validateNip44CiphertextStructure(content);
	const conversationKey = nip44.v2.utils.getConversationKey(secretKey, senderPubkey);
	const plaintext = nip44.v2.decrypt(content, conversationKey);
	const parsed: unknown = JSON.parse(plaintext);
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('NIP-46 message must be a JSON object');
	}
	return parsed as Nip46Request | Nip46Response;
}

function isStringTagArray(value: unknown): value is string[][] {
	return (
		Array.isArray(value) &&
		value.every((tag) => Array.isArray(tag) && tag.every((item) => typeof item === 'string'))
	);
}

function asEventTemplate(value: string): EventTemplate {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error('sign_event parameter must be valid JSON');
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('sign_event parameter must be an event object');
	}
	const event = parsed as Record<string, unknown>;
	if (typeof event.kind !== 'number') {
		throw new Error('sign_event event.kind must be a number');
	}
	if (typeof event.content !== 'string') {
		throw new Error('sign_event event.content must be a string');
	}
	if (!isStringTagArray(event.tags)) {
		throw new Error('sign_event event.tags must be an array of string arrays');
	}
	return {
		kind: event.kind,
		content: event.content,
		tags: event.tags,
		created_at:
			typeof event.created_at === 'number' ? event.created_at : Math.floor(Date.now() / 1000),
	};
}

function isNip46Request(message: Nip46Request | Nip46Response): message is Nip46Request {
	return (
		typeof (message as Nip46Request).method === 'string' &&
		Array.isArray((message as Nip46Request).params)
	);
}

interface SessionPermissions {
	methods: Set<Nip46Method>;
	signEventKinds: Set<number>;
}

function parsePermissions(
	value: string | undefined,
	allowedSignEventKinds: Set<number>,
): SessionPermissions {
	const methods = new Set<Nip46Method>([
		'get_public_key',
		'nip44_encrypt',
		'nip44_decrypt',
		'switch_relays',
	]);
	const signEventKinds = new Set(allowedSignEventKinds);
	if (!value) return { methods, signEventKinds };
	methods.clear();
	signEventKinds.clear();
	for (const rawPermission of value.split(',')) {
		const permission = rawPermission.trim();
		if (!permission) continue;
		if (permission.startsWith('sign_event:')) {
			const kind = Number(permission.slice('sign_event:'.length));
			if (Number.isInteger(kind) && allowedSignEventKinds.has(kind)) {
				signEventKinds.add(kind);
			}
			continue;
		}
		if (
			isSupportedMethod(permission) &&
			permission !== 'connect' &&
			permission !== 'sign_event' &&
			permission !== 'ping'
		) {
			methods.add(permission);
		}
	}
	return { methods, signEventKinds };
}

function normalizeRelayUrl(value: string) {
	try {
		return new URL(value).href;
	} catch {
		return null;
	}
}

function isPermittedAuthTemplate(template: EventTemplate, relays: string[]): boolean {
	if (template.kind !== 22242 || template.content !== '') return false;
	const challengeTags = template.tags.filter((tag) => tag[0] === 'challenge');
	const relayTags = template.tags.filter((tag) => tag[0] === 'relay');
	if (challengeTags.length !== 1 || !challengeTags[0]?.[1]) return false;
	if (relayTags.length !== 1 || !relayTags[0]?.[1]) return false;
	if (template.tags.length !== 2) return false;
	const now = Math.floor(Date.now() / 1000);
	if (!Number.isSafeInteger(template.created_at) || Math.abs(now - template.created_at) > 600) {
		return false;
	}
	const allowedRelays = new Set(relays.map(normalizeRelayUrl).filter((relay) => relay !== null));
	const requestedRelay = normalizeRelayUrl(relayTags[0][1]);
	return requestedRelay !== null && allowedRelays.has(requestedRelay);
}

export function createNip46BunkerHandler(options: Nip46BunkerHandlerOptions): Nip46BunkerHandler {
	validateSecretKey(options.signerSecretKey, 'signerSecretKey');
	validateSecretKey(options.userSecretKey, 'userSecretKey');
	if (typeof options.secret !== 'string' || options.secret.trim().length === 0) {
		throw new Error('NIP-46 bunker pairing secret is required');
	}

	const signerPubkey = getPublicKey(options.signerSecretKey);
	const userPubkey = getPublicKey(options.userSecretKey);
	const allowedSignEventKinds = new Set(options.allowedSignEventKinds ?? [13, 22242]);
	const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_NIP46_SESSION_TTL_MS;
	const nowMs = options.now ?? (() => Date.now());
	const sessions = new Map<string, number>();
	const permissionsByClient = new Map<string, SessionPermissions>();
	const authRequestWindows = new Map<string, { startedAt: number; count: number }>();
	const unauthRequestWindows = new Map<string, { startedAt: number; count: number }>();
	const authSeenRequestIds = new Map<string, number>();
	const unauthSeenRequestIds = new Map<string, number>();
	let secretConsumedBy: string | null = null;

	function isSessionActive(clientPubkey: string): boolean {
		const expiresAt = sessions.get(clientPubkey);
		if (expiresAt === undefined) return false;
		if (nowMs() >= expiresAt) {
			sessions.delete(clientPubkey);
			permissionsByClient.delete(clientPubkey);
			return false;
		}
		return true;
	}

	function revokeSession(clientPubkey: string): boolean {
		const existed = sessions.delete(clientPubkey);
		permissionsByClient.delete(clientPubkey);
		return existed;
	}

	function revokeAllSessions(): void {
		sessions.clear();
		permissionsByClient.clear();
	}

	function consumeRequestCapacity(clientPubkey: string, authenticated: boolean) {
		const now = nowMs();
		const windows = authenticated ? authRequestWindows : unauthRequestWindows;
		const limit = authenticated
			? MAX_NIP46_REQUESTS_PER_MINUTE
			: MAX_NIP46_UNAUTH_REQUESTS_PER_MINUTE;
		if (windows.size >= MAX_TRACKED_CLIENTS && !windows.has(clientPubkey)) {
			for (const [key, entry] of windows) {
				if (now - entry.startedAt >= 60_000) windows.delete(key);
			}
			while (windows.size >= MAX_TRACKED_CLIENTS) {
				const oldest = windows.keys().next().value;
				if (oldest === undefined) break;
				windows.delete(oldest);
			}
		}
		const current = windows.get(clientPubkey);
		const window =
			!current || now - current.startedAt >= 60_000 ? { startedAt: now, count: 0 } : current;
		window.count++;
		windows.delete(clientPubkey);
		windows.set(clientPubkey, window);
		return window.count <= limit;
	}

	function recordRequestId(
		clientPubkey: string,
		requestId: string,
		authenticated: boolean,
	): boolean {
		const now = nowMs();
		const seenTable = authenticated ? authSeenRequestIds : unauthSeenRequestIds;
		const key = `${clientPubkey}:${requestId}`;
		const seenAt = seenTable.get(key);
		if (seenAt !== undefined && now - seenAt < REPLAY_TTL_MS) {
			return false;
		}
		if (seenTable.size >= MAX_REPLAY_ENTRIES) {
			for (const [entryKey, ts] of seenTable) {
				if (now - ts >= REPLAY_TTL_MS) seenTable.delete(entryKey);
			}
			while (seenTable.size >= MAX_REPLAY_ENTRIES) {
				const oldest = seenTable.keys().next().value;
				if (oldest === undefined) break;
				seenTable.delete(oldest);
			}
		}
		seenTable.delete(key);
		seenTable.set(key, now);
		return true;
	}

	function requireSession(clientPubkey: string): Nip46Response | null {
		if (!isSessionActive(clientPubkey)) {
			return { id: '', error: 'not connected' };
		}
		return null;
	}

	function requirePermission(clientPubkey: string, method: Nip46Method, kind?: number): void {
		if (method === 'ping' || method === 'logout') return;
		const permissions = permissionsByClient.get(clientPubkey);
		if (!permissions) throw new Error('not connected');
		if (method === 'sign_event') {
			if (kind === undefined || !permissions.signEventKinds.has(kind)) {
				throw new Error(`sign_event kind ${kind ?? 'unknown'} is not permitted`);
			}
			return;
		}
		if (!permissions.methods.has(method)) {
			throw new Error(`${method} is not permitted`);
		}
	}

	async function handleConnectedRequest(
		clientPubkey: string,
		request: Nip46Request,
	): Promise<Nip46Response> {
		switch (request.method) {
			case 'ping':
				return { id: request.id, result: 'pong' };
			case 'logout':
				revokeSession(clientPubkey);
				return { id: request.id, result: 'ack' };
			case 'get_public_key':
				requirePermission(clientPubkey, 'get_public_key');
				return { id: request.id, result: userPubkey };
			case 'switch_relays':
				requirePermission(clientPubkey, 'switch_relays');
				return { id: request.id, result: JSON.stringify(options.relays) };
			case 'sign_event': {
				const eventJson = request.params[0];
				if (!eventJson) throw new Error('sign_event requires an event parameter');
				const template = asEventTemplate(eventJson);
				requirePermission(clientPubkey, 'sign_event', template.kind);
				if (template.kind === 22242 && !isPermittedAuthTemplate(template, options.relays)) {
					throw new Error(
						'sign_event kind 22242 is only permitted for fresh configured-relay AUTH',
					);
				}
				const signed = finalizeEvent(template, options.userSecretKey);
				return { id: request.id, result: JSON.stringify(signed) };
			}
			case 'nip44_encrypt': {
				requirePermission(clientPubkey, 'nip44_encrypt');
				const [pubkey, plaintext] = request.params;
				if (!pubkey || plaintext === undefined) {
					throw new Error('nip44_encrypt requires pubkey and plaintext');
				}
				if (!HEX_PUBKEY_RE.test(pubkey)) {
					throw new Error('nip44_encrypt pubkey must be lowercase 64-hex');
				}
				if (pubkey !== userPubkey && pubkey !== clientPubkey) {
					throw new Error(
						'nip44_encrypt is only permitted for the user or connected client pubkey',
					);
				}
				const conversationKey = nip44.v2.utils.getConversationKey(options.userSecretKey, pubkey);
				return { id: request.id, result: nip44.v2.encrypt(plaintext, conversationKey) };
			}
			case 'nip44_decrypt': {
				requirePermission(clientPubkey, 'nip44_decrypt');
				const [pubkey, ciphertext] = request.params;
				if (!pubkey || !ciphertext) {
					throw new Error('nip44_decrypt requires pubkey and ciphertext');
				}
				if (!HEX_PUBKEY_RE.test(pubkey)) {
					throw new Error('nip44_decrypt pubkey must be lowercase 64-hex');
				}
				const conversationKey = nip44.v2.utils.getConversationKey(options.userSecretKey, pubkey);
				try {
					return { id: request.id, result: nip44.v2.decrypt(ciphertext, conversationKey) };
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					throw new Error(`nip44_decrypt_failed: ${detail}`);
				}
			}
			default:
				return { id: request.id, error: `unsupported method: ${request.method}` };
		}
	}

	return {
		getSignerPublicKey: () => signerPubkey,
		getUserPublicKey: () => userPubkey,
		isSessionActive,
		isPaired: () => secretConsumedBy !== null,
		getPairedClient: () => secretConsumedBy,
		revokeSession,
		revokeAllSessions,
		async handleRequest(clientPubkey, request) {
			if (!/^[0-9a-f]{64}$/.test(clientPubkey)) {
				return { id: '', error: 'client pubkey must be lowercase 64-hex' };
			}
			if (!request.id) return { id: '', error: 'request id is required' };
			if (request.id.length > 128) {
				return { id: '', error: 'request id must contain at most 128 characters' };
			}
			const authenticated = isSessionActive(clientPubkey);
			if (
				!Array.isArray(request.params) ||
				request.params.length > 8 ||
				request.params.some(
					(param) =>
						typeof param !== 'string' || TEXT_ENCODER.encode(param).length > MAX_NIP46_PARAM_BYTES,
				)
			) {
				return { id: request.id, error: 'request parameters exceed NIP-46 limits' };
			}
			if (!consumeRequestCapacity(clientPubkey, authenticated)) {
				return { id: request.id, error: 'rate-limited: too many NIP-46 requests' };
			}
			if (!recordRequestId(clientPubkey, request.id, authenticated)) {
				return { id: request.id, error: 'duplicate request id' };
			}
			if (!isSupportedMethod(request.method)) {
				return { id: request.id, error: `unsupported method: ${request.method}` };
			}
			try {
				if (request.method === 'connect') {
					const requestedSignerPubkey = request.params[0];
					const providedSecret = request.params[1];
					const requestedPermissions = request.params[2];
					if (requestedSignerPubkey && requestedSignerPubkey !== signerPubkey) {
						return { id: request.id, error: 'connect requested the wrong signer pubkey' };
					}
					if (isSessionActive(clientPubkey)) {
						return { id: request.id, result: 'ack' };
					}
					if (!safeCompareSecret(providedSecret, options.secret)) {
						return { id: request.id, error: 'invalid bunker secret' };
					}
					if (secretConsumedBy !== null) {
						return { id: request.id, error: 'bunker secret has already been used' };
					}
					secretConsumedBy = clientPubkey;
					sessions.set(clientPubkey, nowMs() + sessionTtlMs);
					permissionsByClient.set(
						clientPubkey,
						parsePermissions(requestedPermissions, allowedSignEventKinds),
					);
					// Carry the initial connect request into the authenticated replay & rate-limit tables
					// so its request ID cannot be replayed once authenticated.
					consumeRequestCapacity(clientPubkey, true);
					recordRequestId(clientPubkey, request.id, true);
					return { id: request.id, result: 'ack' };
				}

				const sessionError = requireSession(clientPubkey);
				if (sessionError) {
					return { ...sessionError, id: request.id };
				}
				return await handleConnectedRequest(clientPubkey, request);
			} catch (error) {
				return { id: request.id, error: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

/**
 * Start a relay-backed NIP-46 bunker service around the pure request handler.
 */
export function startNip46BunkerService(options: Nip46BunkerHandlerOptions): Nip46BunkerService {
	const handler = createNip46BunkerHandler(options);
	const pool = options.relayPool ?? (new ResilientSimplePool() as Nip46RelayPool);
	const signerPubkey = handler.getSignerPublicKey();
	const nowMs = options.now ?? (() => Date.now());
	const authTasks = new BoundedTaskQueue(MAX_NIP46_CONCURRENCY, MAX_NIP46_QUEUE);
	const unauthTasks = new BoundedTaskQueue(MAX_NIP46_UNAUTH_CONCURRENCY, MAX_NIP46_UNAUTH_QUEUE);
	const authSeenEventIds = new Set<string>();
	const unauthSeenEventIds = new Set<string>();
	const preCryptoWindows = new Map<string, { startedAt: number; count: number }>();
	let globalUnauthWindow = { startedAt: nowMs(), count: 0 };
	const relayInvalidCounts = new Map<string, number>();
	const quarantinedRelays = new Set<string>();
	const subs = new Map<string, { close(): void }>();
	let closed = false;
	let closePromise: Promise<void> | null = null;

	function consumePreCryptoBudget(senderPubkey: string, authenticated: boolean): boolean {
		const now = nowMs();
		if (!authenticated) {
			if (now - globalUnauthWindow.startedAt >= 60_000) {
				globalUnauthWindow = { startedAt: now, count: 0 };
			}
			globalUnauthWindow.count++;
			if (globalUnauthWindow.count > MAX_NIP46_GLOBAL_UNAUTH_PER_MINUTE) {
				return false;
			}
		}
		const limit = authenticated
			? MAX_NIP46_REQUESTS_PER_MINUTE
			: MAX_NIP46_UNAUTH_REQUESTS_PER_MINUTE;
		if (preCryptoWindows.size >= MAX_TRACKED_CLIENTS && !preCryptoWindows.has(senderPubkey)) {
			for (const [key, entry] of preCryptoWindows) {
				if (now - entry.startedAt >= 60_000) preCryptoWindows.delete(key);
			}
			while (preCryptoWindows.size >= MAX_TRACKED_CLIENTS) {
				const oldest = preCryptoWindows.keys().next().value;
				if (oldest === undefined) break;
				preCryptoWindows.delete(oldest);
			}
		}
		const existing = preCryptoWindows.get(senderPubkey);
		const window =
			!existing || now - existing.startedAt >= 60_000 ? { startedAt: now, count: 0 } : existing;
		window.count++;
		preCryptoWindows.delete(senderPubkey);
		preCryptoWindows.set(senderPubkey, window);
		return window.count <= limit;
	}

	function recordInvalidFromRelay(relay: string): void {
		const count = (relayInvalidCounts.get(relay) ?? 0) + 1;
		relayInvalidCounts.set(relay, count);
		if (count >= MAX_NIP46_INVALID_EVENTS_PER_RELAY) {
			quarantinedRelays.add(relay);
			const sub = subs.get(relay);
			if (sub) {
				subs.delete(relay);
				try {
					sub.close();
				} catch {
					// Ignore close errors
				}
			}
		}
	}

	function recordSeenEventId(seenSet: Set<string>, eventId: string): void {
		if (seenSet.size >= MAX_REPLAY_ENTRIES) {
			const oldest = seenSet.values().next().value;
			if (oldest !== undefined) seenSet.delete(oldest);
		}
		seenSet.add(eventId);
	}

	const uniqueRelays = [...new Set(options.relays)];
	for (const relay of uniqueRelays) {
		const sub = pool.subscribeMany(
			[relay],
			{
				kinds: [NIP46_KIND],
				'#p': [signerPubkey],
			},
			{
				onevent: (event) => {
					if (closed || quarantinedRelays.has(relay)) return;

					// 1. Cheap shape, tag, timestamp, and NIP-44 ciphertext structure checks BEFORE any crypto.
					const transportError = validateNip46TransportEvent(
						event,
						signerPubkey,
						Math.floor(nowMs() / 1000),
					);
					if (transportError) {
						recordInvalidFromRelay(relay);
						return;
					}

					// 2. Reject non-session senders early once pairing secret has been consumed.
					const isActiveSession = handler.isSessionActive(event.pubkey);
					if (handler.isPaired() && !isActiveSession) {
						return;
					}

					// 3. Check isolated replay cache before Schnorr verification or ECDH.
					const seenSet = isActiveSession ? authSeenEventIds : unauthSeenEventIds;
					if (seenSet.has(event.id)) return;

					// 4. Enforce pre-crypto per-pubkey and global rate limits before verifyEvent/ECDH.
					if (!consumePreCryptoBudget(event.pubkey, isActiveSession)) {
						return;
					}

					// 5. Verify Schnorr signature only after passing all cheap pre-crypto gates.
					if (!verifyEvent(event)) {
						recordInvalidFromRelay(relay);
						return;
					}

					// 6. Route authenticated and unauthenticated work to isolated queues and record
					//    event.id only once accepted by the queue so dropped frames can be retried.
					const queue = isActiveSession ? authTasks : unauthTasks;
					const taskPromise = queue.run(async () => {
						try {
							if (closed) return;
							const decrypted = decryptNip46Message(
								options.signerSecretKey,
								event.pubkey,
								event.content,
							);
							if (!isNip46Request(decrypted)) return;

							// Drop unauthenticated non-connect traffic silently without signing/publishing.
							const activeBefore = handler.isSessionActive(event.pubkey);
							if (!activeBefore && decrypted.method !== 'connect') {
								return;
							}

							const response = await handler.handleRequest(event.pubkey, decrypted);
							if (closed) return;

							// Drop unauthorized or rate-limited failures silently without running
							// encryptNip46Message, finalizeEvent, or publishing to relays.
							if (response.error) {
								if (!activeBefore || response.error.startsWith('rate-limited:')) {
									return;
								}
							}

							const encryptedResponse = encryptNip46Message(
								options.signerSecretKey,
								event.pubkey,
								response,
							);
							const responseEvent = finalizeEvent(
								{
									kind: NIP46_KIND,
									content: encryptedResponse,
									tags: [['p', event.pubkey]],
									created_at: Math.floor(nowMs() / 1000),
								},
								options.signerSecretKey,
							);
							const publications = await Promise.allSettled(
								pool.publish(options.relays, responseEvent),
							);
							if (!publications.some((result) => result.status === 'fulfilled')) {
								throw new Error('Failed to publish NIP-46 response');
							}
						} catch {
							// Ignore malformed or unrelated NIP-46 events on shared relays.
						}
					});

					recordSeenEventId(seenSet, event.id);
					return taskPromise.catch(() => {
						// Queue was full or closed — remove from seenSet so a legitimate retry is not poisoned.
						seenSet.delete(event.id);
					});
				},
			},
		);
		subs.set(relay, sub);
	}

	return {
		close() {
			if (!closePromise) {
				closePromise = (async () => {
					closed = true;
					for (const sub of subs.values()) {
						try {
							sub.close();
						} catch {
							// Ignore close errors
						}
					}
					subs.clear();
					await Promise.all([authTasks.close(), unauthTasks.close()]);
					if (pool.destroy) pool.destroy();
					else pool.close(options.relays);
					options.signerSecretKey.fill(0);
					options.userSecretKey.fill(0);
				})();
			}
			return closePromise;
		},
	};
}
