/**
 * NIP-46 Bunker (Remote Signer) Support
 *
 * Allows users to authenticate using a remote signer (bunker)
 * instead of providing their nsec directly.
 *
 * L4: Integration-Contractor - NIP-46 protocol compliance
 * L5: Journey-Validator - Secure authentication flow
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isLocalhostHostname, isPrivateOrLinkLocalIpLiteral } from '@redshift/crypto';
import { ResilientSimplePool } from '@redshift/rate-limiter';
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/core';
import {
	type BunkerPointer,
	BunkerSigner,
	type BunkerSignerParams,
	parseBunkerInput,
} from 'nostr-tools/nip46';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { getRelays } from './config';
import { AuthError } from './errors';
import type { BunkerAuth } from './types';
import { validateRelayUrl } from './validation';

const DEFAULT_BUNKER_CONNECT_TIMEOUT_MS = 15000;
const HEX_PUBKEY_PATTERN = /^[0-9a-f]{64}$/;
const MAX_BUNKER_RELAYS = 16;

export interface ValidateBunkerRelayOptions {
	allowLoopback?: boolean;
}

function isExplicitLoopbackHost(hostname: string): boolean {
	const bare = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
	return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
}

function hasLoopbackRelay(relays: string[]): boolean {
	return relays.some((relay) => {
		try {
			return isExplicitLoopbackHost(new URL(relay).hostname);
		} catch {
			return false;
		}
	});
}

/**
 * Validate relay URLs supplied by a bunker URI or a remote switch_relays response.
 * Prevents SSRF / plaintext WS downgrade to non-loopback or non-WebSocket targets.
 */
export function validateBunkerRelayUrls(
	relays: unknown,
	options: ValidateBunkerRelayOptions = {},
): string[] {
	const { allowLoopback = true } = options;
	if (!Array.isArray(relays) || relays.length === 0) {
		throw new AuthError('Bunker returned no valid relay URLs', 'bunker');
	}
	if (relays.length > MAX_BUNKER_RELAYS) {
		throw new AuthError(`Bunker returned too many relay URLs (max ${MAX_BUNKER_RELAYS})`, 'bunker');
	}
	const normalized = new Set<string>();
	for (const entry of relays) {
		if (typeof entry !== 'string') {
			throw new AuthError('Bunker relay URL must be a string', 'bunker');
		}
		const trimmed = entry.trim();
		if (!trimmed || /[\s\x00-\x1f\x7f-\x9f]/.test(trimmed)) {
			throw new AuthError(
				'Bunker relay URL contains invalid whitespace or control characters',
				'bunker',
			);
		}
		const validation = validateRelayUrl(trimmed);
		if (!validation.valid) {
			throw new AuthError(`Unsafe bunker relay URL: ${validation.error}`, 'bunker');
		}
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) {
			throw new AuthError('Bunker relay URL must not contain embedded credentials', 'bunker');
		}
		const explicitLoopback = isExplicitLoopbackHost(parsed.hostname);
		if (explicitLoopback) {
			if (!allowLoopback) {
				throw new AuthError(
					'Bunker relay URL must not switch from remote relays to loopback',
					'bunker',
				);
			}
		} else {
			if (parsed.protocol !== 'wss:') {
				throw new AuthError(
					'Unencrypted ws:// bunker relays are only allowed for loopback',
					'bunker',
				);
			}
			if (isPrivateOrLinkLocalIpLiteral(parsed.hostname) || isLocalhostHostname(parsed.hostname)) {
				throw new AuthError(
					'Bunker relay URL must not target a private, link-local, or mapped loopback IP address',
					'bunker',
				);
			}
		}
		normalized.add(parsed.href);
	}
	return [...normalized];
}

/**
 * Sanitize an NIP-46 auth_url before displaying it in a terminal.
 * Rejects control characters / ANSI escapes and restricts to https: (or loopback http:).
 */
export function sanitizeBunkerAuthUrl(rawUrl: string): string | null {
	if (typeof rawUrl !== 'string') return null;
	if (/[\x00-\x1f\x7f-\x9f]/.test(rawUrl)) return null;
	const trimmed = rawUrl.trim();
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === 'https:') {
			return parsed.href;
		}
		if (parsed.protocol === 'http:') {
			const host = parsed.hostname.toLowerCase();
			if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
				return parsed.href;
			}
		}
		return null;
	} catch {
		return null;
	}
}

function validateReturnedUserPubkey(pubkey: string, expectedUserPubkey?: string): string {
	if (typeof pubkey !== 'string' || !HEX_PUBKEY_PATTERN.test(pubkey)) {
		throw new AuthError('Bunker returned an invalid user public key', 'bunker');
	}
	if (expectedUserPubkey && pubkey !== expectedUserPubkey) {
		throw new AuthError(
			'Bunker returned a different user public key than expected; re-authentication is required',
			'bunker',
		);
	}
	return pubkey;
}

function wrapSafeOnAuth(onAuth?: (url: string) => void): (url: string) => void {
	return (rawUrl: string) => {
		const safeUrl = sanitizeBunkerAuthUrl(rawUrl);
		if (!safeUrl) {
			return;
		}
		onAuth?.(safeUrl);
	};
}

async function assertResolvedHostPublic(hostname: string): Promise<void> {
	const bare = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
	if (isExplicitLoopbackHost(bare)) return;
	if (isIP(bare) !== 0) {
		if (isPrivateOrLinkLocalIpLiteral(bare)) {
			throw new AuthError(
				'Bunker relay URL must not target a private, link-local, or loopback IP address',
				'bunker',
			);
		}
		return;
	}
	let addresses: Array<{ address: string }>;
	try {
		addresses = await lookup(bare, { all: true });
	} catch (error) {
		throw new AuthError(
			`Failed to resolve bunker relay host: ${error instanceof Error ? error.message : String(error)}`,
			'bunker',
		);
	}
	if (addresses.length === 0) {
		throw new AuthError('Bunker relay host did not resolve to any IP address', 'bunker');
	}
	for (const record of addresses) {
		if (isPrivateOrLinkLocalIpLiteral(record.address) || isLocalhostHostname(record.address)) {
			throw new AuthError(
				'Bunker relay hostname resolved to a private, link-local, or loopback IP address',
				'bunker',
			);
		}
	}
}

export function guardBunkerPool(
	pool: ResilientSimplePool,
	options: ValidateBunkerRelayOptions = {},
): ResilientSimplePool {
	const validate = (relays: string[]) => validateBunkerRelayUrls(relays, options);

	const originalSubscribe = pool.subscribe.bind(pool);
	pool.subscribe = ((relays: string[], ...rest: unknown[]) => {
		const valid = validate(relays);
		return (originalSubscribe as (r: string[], ...a: unknown[]) => unknown)(valid, ...rest);
	}) as typeof pool.subscribe;

	const originalSubscribeMany = pool.subscribeMany.bind(pool);
	pool.subscribeMany = ((relays: string[], ...rest: unknown[]) => {
		const valid = validate(relays);
		return (originalSubscribeMany as (r: string[], ...a: unknown[]) => unknown)(valid, ...rest);
	}) as typeof pool.subscribeMany;

	const originalSubscribeMap = pool.subscribeMap.bind(pool);
	pool.subscribeMap = ((requests: { url: string; filter: unknown }[], ...rest: unknown[]) => {
		const validRequests = requests.map((req) => ({
			...req,
			url: validate([req.url])[0]!,
		}));
		return (
			originalSubscribeMap as (reqs: { url: string; filter: unknown }[], ...a: unknown[]) => unknown
		)(validRequests, ...rest);
	}) as typeof pool.subscribeMap;

	const originalPublish = pool.publish.bind(pool);
	pool.publish = ((relays: string[], ...rest: unknown[]) => {
		const valid = validate(relays);
		return (originalPublish as (r: string[], ...a: unknown[]) => unknown)(valid, ...rest);
	}) as typeof pool.publish;

	const originalEnsureRelay = pool.ensureRelay.bind(pool);
	pool.ensureRelay = (async (
		url: string,
		params?: Parameters<ResilientSimplePool['ensureRelay']>[1],
	) => {
		const validUrl = validate([url])[0]!;
		const parsed = new URL(validUrl);
		if (!isExplicitLoopbackHost(parsed.hostname)) {
			await assertResolvedHostPublic(parsed.hostname);
		}
		const relay = await originalEnsureRelay(validUrl, params);
		relay.onnotice = () => {};
		return relay;
	}) as typeof pool.ensureRelay;

	return pool;
}

async function safeSwitchBunkerRelays(
	signer: BunkerSigner,
	timeoutMs?: number,
	allowLoopback = false,
): Promise<void> {
	const previousRelays = [...signer.bp.relays];
	await withBunkerTimeout(signer.switchRelays(), timeoutMs, 'Timed out switching bunker relays');
	try {
		signer.bp.relays = validateBunkerRelayUrls(signer.bp.relays, { allowLoopback });
	} catch (error) {
		signer.bp.relays = previousRelays;
		throw error;
	}
}

/** Run a bunker operation with a bounded wait and always clear the timeout handle. */
export async function withBunkerTimeout<T>(
	operation: Promise<T>,
	timeoutMs = DEFAULT_BUNKER_CONNECT_TIMEOUT_MS,
	message = 'Timed out connecting to bunker',
): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<T>((_, reject) => {
				timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

/**
 * Result of bunker connection
 */
export interface BunkerConnection {
	/** The connected signer */
	signer: BunkerSigner;
	/** User's public key (hex) */
	userPubkey: string;
	/** The bunker pointer for reconnection */
	bunkerPointer: BunkerPointer;
	/** Client secret key (for reconnection) */
	clientSecretKey: Uint8Array;
}

/**
 * Bunker connection options
 */
export interface BunkerConnectOptions {
	/** Callback when auth URL is needed (for web auth flow) */
	onAuth?: (url: string) => void;
	/** Timeout for connection in ms */
	timeout?: number;
	/** Use a one-shot pairing secret from env auth. Never set for persisted auth. */
	usePairingSecret?: boolean;
	/** Expected user pubkey (hex) to pin across reconnects (mitigates NIP-46 key swap) */
	expectedUserPubkey?: string;
}

const bunkerSignerPools = new WeakMap<BunkerSigner, ResilientSimplePool>();

function createBunkerSigner(
	clientSecretKey: Uint8Array,
	bp: BunkerPointer,
	params: BunkerSignerParams,
) {
	const validatedRelays = validateBunkerRelayUrls(bp.relays);
	const allowLoopback = hasLoopbackRelay(validatedRelays);
	const validatedBp: BunkerPointer = {
		...bp,
		relays: validatedRelays,
	};
	const pool = guardBunkerPool(new ResilientSimplePool(), { allowLoopback });
	const signer = BunkerSigner.fromBunker(clientSecretKey, validatedBp, {
		...params,
		onauth: wrapSafeOnAuth(params.onauth),
		pool,
	});
	bunkerSignerPools.set(signer, pool);
	return { signer, allowLoopback };
}

/** Close both the NIP-46 subscription and its owned relay pool. */
export async function closeBunkerSigner(signer: BunkerSigner) {
	const pool = bunkerSignerPools.get(signer);
	pool?.beginClose();
	try {
		await signer.close();
	} finally {
		pool?.destroy();
		bunkerSignerPools.delete(signer);
	}
}

/**
 * Parse a bunker URL or NIP-05 identifier.
 *
 * Supported formats:
 * - bunker://<pubkey>?relay=wss://...&secret=...
 * - user@domain.com (NIP-05 with NIP-46 support)
 *
 * @param input - Bunker URL or NIP-05 identifier
 * @returns BunkerPointer or null if invalid
 */
export async function parseBunkerUrl(input: string): Promise<BunkerPointer | null> {
	return parseBunkerInput(input);
}

/**
 * Connect to a bunker using a bunker:// URL or NIP-05.
 *
 * @param bunkerUrl - The bunker URL or NIP-05 identifier
 * @param options - Connection options
 * @returns BunkerConnection with signer and pubkey
 */
export async function connectToBunker(
	bunkerUrl: string,
	options: BunkerConnectOptions = {},
): Promise<BunkerConnection> {
	// Parse bunker input
	const bp = await parseBunkerInput(bunkerUrl);
	if (!bp) {
		throw new Error('Invalid bunker URL or NIP-05 input');
	}

	// Generate client keypair
	const clientSecretKey = generateSecretKey();

	// Set up params
	const params: BunkerSignerParams = {};
	if (options.onAuth) {
		params.onauth = options.onAuth;
	}

	// Create signer from bunker pointer with an explicitly owned relay pool.
	let signer: BunkerSigner;
	let allowLoopback: boolean;
	try {
		({ signer, allowLoopback } = createBunkerSigner(clientSecretKey, bp, params));
	} catch (error) {
		clientSecretKey.fill(0);
		throw error;
	}

	try {
		// Connect to the bunker
		await withBunkerTimeout(signer.connect(), options.timeout, 'Timed out connecting to bunker');

		// Get and validate the user's public key
		const userPubkey = validateReturnedUserPubkey(
			await withBunkerTimeout(
				signer.getPublicKey(),
				options.timeout,
				'Timed out fetching bunker public key',
			),
			options.expectedUserPubkey,
		);
		await safeSwitchBunkerRelays(signer, options.timeout, allowLoopback);

		return {
			signer,
			userPubkey,
			bunkerPointer: signer.bp,
			clientSecretKey,
		};
	} catch (error) {
		// Clean up and zero ephemeral client secret key without masking the failure.
		await closeBunkerSigner(signer).catch(() => undefined);
		clientSecretKey.fill(0);
		throw error;
	}
}

/**
 * Reconnect to a bunker using stored credentials.
 *
 * @param bp - The bunker pointer
 * @param clientSecretKey - The client's secret key from previous connection
 * @param options - Connection options
 * @returns BunkerConnection
 */
export async function reconnectToBunker(
	bp: BunkerPointer,
	clientSecretKey: Uint8Array,
	options: BunkerConnectOptions = {},
): Promise<BunkerConnection> {
	const params: BunkerSignerParams = {};
	if (options.onAuth) {
		params.onauth = options.onAuth;
	}

	let signer: BunkerSigner;
	let allowLoopback: boolean;
	try {
		({ signer, allowLoopback } = createBunkerSigner(clientSecretKey, bp, params));
	} catch (error) {
		clientSecretKey.fill(0);
		throw error;
	}

	try {
		await withBunkerTimeout(signer.connect(), options.timeout, 'Timed out connecting to bunker');
		const userPubkey = validateReturnedUserPubkey(
			await withBunkerTimeout(
				signer.getPublicKey(),
				options.timeout,
				'Timed out fetching bunker public key',
			),
			options.expectedUserPubkey,
		);
		await safeSwitchBunkerRelays(signer, options.timeout, allowLoopback);

		return {
			signer,
			userPubkey,
			bunkerPointer: signer.bp,
			clientSecretKey,
		};
	} catch (error) {
		await closeBunkerSigner(signer).catch(() => undefined);
		clientSecretKey.fill(0);
		throw error;
	}
}

/**
 * Attempt a best-effort NIP-46 logout RPC to revoke the active bunker session
 * before clearing local credentials.
 */
export async function logoutBunkerSession(auth: BunkerAuth, timeoutMs = 5000): Promise<boolean> {
	if (!auth.clientSecretKey) return false;
	let clientSecretKey: Uint8Array;
	try {
		clientSecretKey = decodeClientSecretKey(auth.clientSecretKey);
	} catch {
		return false;
	}
	let signer: BunkerSigner | null = null;
	try {
		({ signer } = createBunkerSigner(clientSecretKey, bunkerAuthToPointer(auth, false), {}));
		await withBunkerTimeout(
			(signer as BunkerSigner & { logout: () => Promise<void> }).logout(),
			timeoutMs,
			'Timed out logging out of bunker session',
		);
		return true;
	} catch {
		return false;
	} finally {
		if (signer) {
			await closeBunkerSigner(signer).catch(() => undefined);
		}
		clientSecretKey.fill(0);
	}
}

/**
 * Convert stored bunker auth metadata into a nostr-tools BunkerPointer.
 */
export function bunkerAuthToPointer(auth: BunkerAuth, includeSecret = false): BunkerPointer {
	return {
		pubkey: auth.bunkerPubkey,
		relays: auth.relays,
		secret: includeSecret ? (auth.secret ?? null) : null,
	};
}

/**
 * Decode a hex-encoded 32-byte client secret key from config/keychain storage.
 */
export function decodeClientSecretKey(hexKey: string): Uint8Array {
	if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
		throw new Error('Invalid bunker client secret key: expected 64 hex characters');
	}
	const key = new Uint8Array(32);
	for (let i = 0; i < key.length; i++) {
		key[i] = Number.parseInt(hexKey.slice(i * 2, i * 2 + 2), 16);
	}
	return key;
}

/**
 * Reconnect from stored bunker auth metadata.
 */
export async function reconnectFromBunkerAuth(
	auth: BunkerAuth,
	options: BunkerConnectOptions = {},
): Promise<BunkerConnection> {
	if (!auth.clientSecretKey) {
		throw new AuthError(
			'Bunker client key is unavailable; re-authentication is required.',
			'bunker',
		);
	}
	const expectedUserPubkey = options.expectedUserPubkey ?? auth.userPubkey;
	return reconnectToBunker(
		bunkerAuthToPointer(auth, options.usePairingSecret === true),
		decodeClientSecretKey(auth.clientSecretKey),
		expectedUserPubkey !== undefined ? { ...options, expectedUserPubkey } : options,
	);
}

/**
 * Create a nostrconnect:// URI for client-initiated connection.
 *
 * The user scans this with their bunker app to authorize the connection.
 *
 * @param relays - Relay URLs for communication
 * @param name - Application name to display
 * @returns Object with URI and wait function
 */
export interface NostrConnectOptions {
	onAuth?: (url: string) => void;
}

export async function createNostrConnectUri(
	relays?: string[],
	name = 'Redshift',
	options: NostrConnectOptions = {},
): Promise<{
	uri: string;
	clientSecretKey: Uint8Array;
	waitForConnection: (timeout?: number) => Promise<BunkerConnection>;
}> {
	// Validate relay URLs upfront before creating URI or connecting
	const relayUrls = validateBunkerRelayUrls(relays || (await getRelays()));
	const allowLoopback = hasLoopbackRelay(relayUrls);

	const clientSecretKey = generateSecretKey();
	const clientPubkey = getPublicKey(clientSecretKey);

	// Generate a random secret
	const secret = Array.from(crypto.getRandomValues(new Uint8Array(16)))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

	// Build URI
	const params = new URLSearchParams();
	for (const relay of relayUrls) {
		params.append('relay', relay);
	}
	params.set('secret', secret);
	params.set('name', name);
	params.set('perms', 'get_public_key,switch_relays,sign_event:13,nip44_encrypt,nip44_decrypt');

	const uri = `nostrconnect://${clientPubkey}?${params.toString()}`;

	return {
		uri,
		clientSecretKey,
		waitForConnection: async (timeout = 120000) => {
			const pool = guardBunkerPool(new ResilientSimplePool(), { allowLoopback });
			const safeOnAuth = wrapSafeOnAuth(options.onAuth);
			let signer: BunkerSigner;
			try {
				const fromUriParams: BunkerSignerParams & { skipSwitchRelays?: boolean } = {
					pool,
					onauth: safeOnAuth,
					skipSwitchRelays: true,
				};
				signer = await BunkerSigner.fromURI(clientSecretKey, uri, fromUriParams, timeout);
			} catch (error) {
				pool.destroy();
				clientSecretKey.fill(0);
				throw error;
			}
			bunkerSignerPools.set(signer, pool);

			try {
				const userPubkey = validateReturnedUserPubkey(
					await withBunkerTimeout(
						signer.getPublicKey(),
						timeout,
						'Timed out fetching bunker public key',
					),
				);
				await safeSwitchBunkerRelays(signer, timeout, allowLoopback);

				// Extract bunker pointer from signer
				const bp = signer.bp;

				return {
					signer,
					userPubkey,
					bunkerPointer: bp,
					clientSecretKey,
				};
			} catch (error) {
				await closeBunkerSigner(signer).catch(() => undefined);
				clientSecretKey.fill(0);
				throw error;
			}
		},
	};
}

/**
 * Wrapper that makes a BunkerSigner compatible with SecretManager.
 * Signs events using the remote bunker instead of a local key.
 */
export class BunkerSecretManager {
	private signer: BunkerSigner;
	private userPubkey: string;
	private relays: string[];
	private timeoutMs: number;
	private clientSecretKey: Uint8Array;

	constructor(
		connection: BunkerConnection,
		relays: string[],
		timeoutMs = DEFAULT_BUNKER_CONNECT_TIMEOUT_MS,
	) {
		this.signer = connection.signer;
		this.userPubkey = connection.userPubkey;
		this.relays = relays;
		this.timeoutMs = timeoutMs;
		this.clientSecretKey = connection.clientSecretKey;
	}

	/**
	 * Get the user's public key
	 */
	getPublicKey(): string {
		return this.userPubkey;
	}

	/**
	 * Get the relay URLs for publishing
	 */
	getRelays(): string[] {
		return this.relays;
	}

	/**
	 * Sign an event using the bunker
	 */
	async signEvent(event: EventTemplate): Promise<VerifiedEvent> {
		return withBunkerTimeout(
			this.signer.signEvent(event),
			this.timeoutMs,
			'Timed out waiting for bunker to sign event',
		);
	}

	/**
	 * Encrypt content using NIP-44 via bunker.
	 */
	async nip44Encrypt(pubkey: string, plaintext: string): Promise<string> {
		return withBunkerTimeout(
			this.signer.nip44Encrypt(pubkey, plaintext),
			this.timeoutMs,
			'Timed out waiting for bunker to encrypt',
		);
	}

	/**
	 * Decrypt content using NIP-44 via bunker.
	 */
	async nip44Decrypt(pubkey: string, ciphertext: string): Promise<string> {
		return withBunkerTimeout(
			this.signer.nip44Decrypt(pubkey, ciphertext),
			this.timeoutMs,
			'Timed out waiting for bunker to decrypt',
		);
	}

	/** Backwards-compatible alias for older callers. */
	async encrypt(pubkey: string, plaintext: string): Promise<string> {
		return this.nip44Encrypt(pubkey, plaintext);
	}

	/** Backwards-compatible alias for older callers. */
	async decrypt(pubkey: string, ciphertext: string): Promise<string> {
		return this.nip44Decrypt(pubkey, ciphertext);
	}

	/**
	 * Close the bunker connection
	 */
	async close(): Promise<void> {
		try {
			await closeBunkerSigner(this.signer);
		} finally {
			this.clientSecretKey.fill(0);
		}
	}
}

/**
 * Validate a bunker URL format.
 *
 * Accepts:
 * - bunker://<64-char-hex-pubkey>... (NIP-46 bunker URI)
 * - user@domain.tld (NIP-05 format with NIP-46 support)
 */
export function isValidBunkerUrl(input: string): boolean {
	if (input.startsWith('bunker://')) {
		// Must have a 64-char hex pubkey after bunker://
		const afterScheme = input.slice('bunker://'.length);
		return /^[0-9a-f]{64}/.test(afterScheme);
	}
	// NIP-05 format: user@domain.tld
	return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input);
}

/**
 * Format bunker pointer for display
 */
export function formatBunkerPointer(bp: BunkerPointer): string {
	const pubkeyShort = `${bp.pubkey.substring(0, 8)}...${bp.pubkey.substring(bp.pubkey.length - 8)}`;
	return `bunker://${pubkeyShort} via ${bp.relays[0] || 'unknown relay'}`;
}
