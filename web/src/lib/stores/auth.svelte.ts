import { isLocalhostHostname, isPrivateOrLinkLocalIpLiteral } from '$lib/crypto';
import type { AuthState, EventTemplate, ProfileMetadata, SignedEvent } from '$lib/types/nostr';
import { ResilientSimplePool } from '@redshift/rate-limiter';
import { getPublicKey, nip19 } from 'nostr-tools';
import type { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import { type BunkerPointer, BunkerSigner, parseBunkerInput } from 'nostr-tools/nip46';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import type { Subscription } from 'rxjs';
import { eventStore } from './nostr.svelte';
import {
	isSecureStorageAvailable,
	secureClearAll,
	secureRemove,
	secureRetrieve,
	secureStore,
} from './secure-storage';

/**
 * Authentication store using Svelte 5 Runes
 * Handles NIP-07 browser extension, local nsec, and NIP-46 bunker authentication
 *
 * Security: When using nsec, the private key is encrypted with a non-extractable
 * AES-GCM key stored in IndexedDB before being saved to sessionStorage.
 * See secure-storage.ts for details.
 */

const NSEC_STORAGE_KEY = 'sk';
const BUNKER_LOCAL_KEY = 'bunker_local_sk';
const BUNKER_CONNECTION_KEY = 'bunker_connection';
const LEGACY_BUNKER_URI_KEY = 'bunker_uri';

export interface StoredBunkerConnection {
	version: 1;
	bunkerPubkey: string;
	relays: string[];
	userPubkey?: string;
}

const HEX_PUBKEY_PATTERN = /^[0-9a-f]{64}$/;
const MAX_BUNKER_RELAYS = 16;
export const BUNKER_RPC_TIMEOUT_MS = 30_000;

export async function withBunkerRpcTimeout<T>(
	operation: Promise<T>,
	label: string,
	timeoutMs = BUNKER_RPC_TIMEOUT_MS,
): Promise<T> {
	let timerId: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeoutPromise = new Promise<never>((_, reject) => {
			timerId = setTimeout(() => {
				reject(new Error(`Bunker ${label} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
		});
		return await Promise.race([operation, timeoutPromise]);
	} finally {
		if (timerId !== undefined) clearTimeout(timerId);
	}
}

export function validateBunkerRelayUrls(relays: readonly string[]): string[] {
	if (!Array.isArray(relays) || relays.length === 0) {
		throw new Error('Bunker connection has no relay URLs');
	}
	if (relays.length > MAX_BUNKER_RELAYS) {
		throw new Error(`Bunker returned too many relay URLs (max ${MAX_BUNKER_RELAYS})`);
	}
	const normalized = new Set<string>();
	for (const raw of relays) {
		if (typeof raw !== 'string') {
			throw new Error('Bunker relay URL must be a string');
		}
		const trimmed = raw.trim();
		if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
			throw new Error('Bunker relay URL contains invalid whitespace or control characters');
		}
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error('Invalid bunker relay URL');
		}
		if (parsed.username || parsed.password) {
			throw new Error('Bunker relay URL must not contain embedded credentials');
		}
		const loopback = isLocalhostHostname(parsed.hostname);
		if (parsed.protocol === 'ws:') {
			if (!loopback) {
				throw new Error('Insecure ws:// bunker relay URL is only allowed for localhost');
			}
		} else if (parsed.protocol === 'wss:') {
			if (!loopback && isPrivateOrLinkLocalIpLiteral(parsed.hostname)) {
				throw new Error('Private or link-local bunker relay IP is not allowed');
			}
		} else {
			throw new Error('Bunker relay URL must use wss:// (or ws:// for localhost)');
		}
		normalized.add(parsed.href);
	}
	return [...normalized];
}

function guardBunkerPool(pool: ResilientSimplePool): ResilientSimplePool {
	const origSubscribeMany = pool.subscribeMany.bind(pool);
	pool.subscribeMany = ((relays: string[], ...rest: unknown[]) => {
		const safeRelays = validateBunkerRelayUrls(relays);
		return (origSubscribeMany as (...args: unknown[]) => unknown)(safeRelays, ...rest);
	}) as typeof pool.subscribeMany;

	const origSubscribeMap = pool.subscribeMap.bind(pool);
	pool.subscribeMap = ((
		requests: { url: string; filter: Record<string, unknown> }[],
		...rest: unknown[]
	) => {
		const urls = requests.map((req) => req.url);
		validateBunkerRelayUrls(urls);
		return (origSubscribeMap as (...args: unknown[]) => unknown)(requests, ...rest);
	}) as typeof pool.subscribeMap;

	const origPublish = pool.publish.bind(pool);
	pool.publish = ((relays: string[], ...rest: unknown[]) => {
		const safeRelays = validateBunkerRelayUrls(relays);
		return (origPublish as (...args: unknown[]) => unknown)(safeRelays, ...rest);
	}) as typeof pool.publish;

	const origEnsureRelay = pool.ensureRelay.bind(pool);
	pool.ensureRelay = ((url: string, ...rest: unknown[]) => {
		const [safeUrl] = validateBunkerRelayUrls([url]);
		return (origEnsureRelay as (...args: unknown[]) => unknown)(safeUrl, ...rest);
	}) as typeof pool.ensureRelay;

	return pool;
}

export interface Nip44CapabilityProvider {
	nip44?: {
		encrypt?: (pubkey: string, plaintext: string) => Promise<string>;
		decrypt?: (pubkey: string, ciphertext: string) => Promise<string>;
	};
}

export function hasNip44Capabilities(
	provider: Nip44CapabilityProvider | undefined = typeof window !== 'undefined'
		? window.nostr
		: undefined,
): boolean {
	return (
		typeof provider?.nip44?.encrypt === 'function' && typeof provider.nip44.decrypt === 'function'
	);
}

export function serializeBunkerConnection(
	pointer: Pick<BunkerPointer, 'pubkey' | 'relays'> & {
		secret?: string | null;
		userPubkey?: string;
	},
): string {
	return JSON.stringify({
		version: 1,
		bunkerPubkey: pointer.pubkey,
		relays: [...pointer.relays],
		...(pointer.userPubkey && HEX_PUBKEY_PATTERN.test(pointer.userPubkey)
			? { userPubkey: pointer.userPubkey }
			: {}),
	} satisfies StoredBunkerConnection);
}

export function bunkerConnectionToUri(connection: StoredBunkerConnection): string {
	const params = new URLSearchParams();
	for (const relay of connection.relays) params.append('relay', relay);
	return `bunker://${connection.bunkerPubkey}?${params.toString()}`;
}

function parseStoredBunkerConnection(value: string): StoredBunkerConnection | null {
	try {
		const parsed = JSON.parse(value) as Record<string, unknown>;
		if (
			parsed.version !== 1 ||
			typeof parsed.bunkerPubkey !== 'string' ||
			!HEX_PUBKEY_PATTERN.test(parsed.bunkerPubkey) ||
			!Array.isArray(parsed.relays) ||
			!parsed.relays.every((relay) => typeof relay === 'string')
		) {
			return null;
		}
		if (
			parsed.userPubkey !== undefined &&
			(typeof parsed.userPubkey !== 'string' || !HEX_PUBKEY_PATTERN.test(parsed.userPubkey))
		) {
			return null;
		}
		const relays = validateBunkerRelayUrls(parsed.relays as string[]);
		return {
			version: 1,
			bunkerPubkey: parsed.bunkerPubkey,
			relays,
			...(typeof parsed.userPubkey === 'string' ? { userPubkey: parsed.userPubkey } : {}),
		};
	} catch {
		return null;
	}
}

// Active bunker signer instance (kept in memory, not serializable)
let activeBunkerSigner: BunkerSigner | null = null;

// Active bunker pool instance (for cleanup on disconnect or error)
let activeBunkerPool: ResilientSimplePool | null = null;
// Active bunker local client secret key (zeroed on teardown/disconnect)
let activeBunkerLocalKey: Uint8Array | null = null;
let activeProfileSubscription: Subscription | null = null;

// Monotonic counter incremented on every connect attempt and disconnect so stale
// async handshakes cannot resurrect logged-out sessions or overwrite newer sessions.
let authGeneration = 0;

export function getAuthGeneration(): number {
	return authGeneration;
}

class AuthFlowCancelledError extends Error {
	constructor() {
		super('Authentication flow superseded or cancelled');
		this.name = 'AuthFlowCancelledError';
	}
}

async function teardownActiveBunker(): Promise<void> {
	const signer = activeBunkerSigner;
	const pool = activeBunkerPool;
	const localKey = activeBunkerLocalKey;
	activeBunkerSigner = null;
	activeBunkerPool = null;
	activeBunkerLocalKey = null;

	if (localKey) {
		localKey.fill(0);
	}
	if (pool) {
		try {
			pool.beginClose();
		} catch {
			// Ignore cleanup errors
		}
	}
	if (signer) {
		try {
			await signer.close();
		} catch {
			// Ignore cleanup errors
		}
	}
	if (pool) {
		try {
			pool.destroy();
		} catch {
			// Ignore cleanup errors
		}
	}
}

function clearCompetingCredentials(keepMethod: 'nip07' | 'nsec' | 'bunker'): void {
	if (!isSecureStorageAvailable()) return;
	if (keepMethod !== 'nsec') {
		secureRemove(NSEC_STORAGE_KEY);
	}
	if (keepMethod !== 'bunker') {
		secureRemove(BUNKER_LOCAL_KEY);
		secureRemove(BUNKER_CONNECTION_KEY);
		secureRemove(LEGACY_BUNKER_URI_KEY);
	}
}

// Auth state using $state rune
let authState = $state<AuthState>({
	method: 'none',
	pubkey: null,
	isConnected: false,
	error: null,
	profile: null,
});

// Track if auth restoration has been attempted (for initial page load)
let authRestorationAttempted = $state(false);

/**
 * Load accepted profile metadata from the shared Applesauce EventStore. Relay I/O is
 * owned by connectAndSync, so profiles use the same active runtime/user relay set.
 */
export function loadProfileFromEventStore(pubkey: string): void {
	const generation = authGeneration;
	activeProfileSubscription?.unsubscribe();
	activeProfileSubscription = eventStore.profile(pubkey).subscribe({
		next: (profile) => {
			if (generation !== authGeneration) return;
			if (!profile) return;
			const metadata: ProfileMetadata = {};
			if (typeof profile.name === 'string') metadata.name = profile.name;
			if (typeof profile.display_name === 'string') metadata.display_name = profile.display_name;
			if (typeof profile.picture === 'string') metadata.picture = profile.picture;
			if (typeof profile.about === 'string') metadata.about = profile.about;
			if (typeof profile.nip05 === 'string') metadata.nip05 = profile.nip05;
			authState.profile = metadata;
		},
		error: (error: unknown) => {
			if (generation !== authGeneration) return;
			console.error(
				'Failed to load profile from EventStore:',
				error instanceof Error ? error : new Error(String(error)),
			);
		},
	});
}

/**
 * Check if NIP-07 extension is available
 */
export function hasNip07Extension(): boolean {
	return typeof window !== 'undefined' && typeof window.nostr !== 'undefined';
}

/**
 * Connect using NIP-07 browser extension (Alby, nos2x, etc.)
 */
export async function connectWithNip07(): Promise<boolean> {
	if (!hasNip07Extension()) {
		authState.error = 'No NIP-07 extension found. Install Alby or nos2x.';
		return false;
	}

	const generation = ++authGeneration;
	try {
		if (!hasNip44Capabilities(window.nostr)) {
			if (generation === authGeneration) {
				authState.error =
					'This extension can sign events but cannot manage secrets. NIP-44 encrypt and decrypt support are required; use a bunker or nsec instead.';
			}
			return false;
		}
		await teardownActiveBunker();
		if (generation !== authGeneration) return false;

		const pubkey = await window.nostr!.getPublicKey();
		if (generation !== authGeneration) return false;

		clearCompetingCredentials('nip07');
		authState = {
			method: 'nip07',
			pubkey,
			isConnected: true,
			error: null,
			profile: null,
		};
		loadProfileFromEventStore(pubkey);
		return true;
	} catch (err) {
		if (generation === authGeneration) {
			const message = err instanceof Error ? err.message : 'Failed to connect';
			authState.error = message;
		}
		return false;
	}
}

/**
 * Parse an nsec string (bech32 or hex) into a Uint8Array secret key
 */
function parseNsec(nsec: string): Uint8Array {
	if (nsec.startsWith('nsec')) {
		const decoded = nip19.decode(nsec);
		if (decoded.type !== 'nsec') {
			throw new Error('Invalid nsec format');
		}
		return decoded.data;
	}
	// Hex format - use Web API instead of Node.js Buffer
	if (nsec.length % 2 !== 0) {
		throw new Error('Invalid hex string: odd length');
	}
	const bytes = new Uint8Array(nsec.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		const byte = Number.parseInt(nsec.substring(i * 2, i * 2 + 2), 16);
		if (Number.isNaN(byte)) {
			throw new Error('Invalid hex string: contains non-hex characters');
		}
		bytes[i] = byte;
	}
	return bytes;
}

/**
 * Connect using a local nsec (private key)
 *
 * Security: The nsec is encrypted with a non-extractable AES-GCM key
 * before being stored in sessionStorage. See secure-storage.ts for details.
 */
export async function connectWithNsec(nsec: string): Promise<boolean> {
	const generation = ++authGeneration;
	let secretKey: Uint8Array | null = null;
	try {
		secretKey = parseNsec(nsec);
		const pubkey = getPublicKey(secretKey);

		await teardownActiveBunker();
		if (generation !== authGeneration) return false;

		// Securely store the nsec (encrypted, cleared on tab close)
		if (isSecureStorageAvailable()) {
			await secureStore(NSEC_STORAGE_KEY, nsec);
			if (generation !== authGeneration) {
				secureRemove(NSEC_STORAGE_KEY);
				return false;
			}
			clearCompetingCredentials('nsec');
		}
		// Note: If secure storage unavailable, we don't persist the key at all

		authState = {
			method: 'nsec',
			pubkey,
			isConnected: true,
			error: null,
			profile: null,
		};
		loadProfileFromEventStore(pubkey);
		return true;
	} catch (err) {
		if (generation === authGeneration) {
			const message = err instanceof Error ? err.message : 'Invalid private key';
			authState.error = message;
		}
		return false;
	} finally {
		secretKey?.fill(0);
	}
}

/**
 * Connect using a NIP-46 bunker URI
 *
 * The bunker URI format is: bunker://<remote-signer-pubkey>?relay=<relay-url>&secret=<secret>
 *
 * @param bunkerUri - The bunker connection URI (e.g., bunker://... or nostrconnect://...)
 */
export async function connectWithBunker(
	bunkerUri: string,
	options: { expectedUserPubkey?: string } = {},
): Promise<boolean> {
	const generation = ++authGeneration;
	let localSecretKey: Uint8Array | null = null;
	let keepLocalKey = false;
	let storedNewLocalKey = false;
	try {
		await teardownActiveBunker();
		if (generation !== authGeneration) return false;

		// Parse the bunker URI
		const bunkerPointer = await parseBunkerInput(bunkerUri);
		if (generation !== authGeneration) return false;
		if (!bunkerPointer) {
			throw new Error('Invalid bunker URI');
		}
		if (!HEX_PUBKEY_PATTERN.test(bunkerPointer.pubkey)) {
			throw new Error('Invalid bunker public key');
		}
		bunkerPointer.relays = validateBunkerRelayUrls(bunkerPointer.relays);

		// Generate or retrieve a local secret key for the bunker session
		if (isSecureStorageAvailable()) {
			const storedLocalKey = await secureRetrieve(BUNKER_LOCAL_KEY);
			if (generation !== authGeneration) return false;
			if (storedLocalKey) {
				localSecretKey = parseNsec(storedLocalKey);
			} else {
				localSecretKey = generateSecretKey();
				const localNsec = nip19.nsecEncode(localSecretKey);
				await secureStore(BUNKER_LOCAL_KEY, localNsec);
				storedNewLocalKey = true;
				if (generation !== authGeneration) {
					secureRemove(BUNKER_LOCAL_KEY);
					return false;
				}
			}
		} else {
			// Generate ephemeral key if secure storage unavailable
			localSecretKey = generateSecretKey();
		}

		// Create the bunker signer instance with a relay-URL-guarded pool
		const pool = guardBunkerPool(new ResilientSimplePool());
		let bunker: BunkerSigner | null = null;
		try {
			bunker = BunkerSigner.fromBunker(localSecretKey, bunkerPointer, {
				pool: pool as unknown as AbstractSimplePool,
			});

			// Connect to the bunker (bounded by RPC timeout so a stalled relay cannot hang forever)
			await withBunkerRpcTimeout(bunker.connect(), 'connect');
			if (generation !== authGeneration) throw new AuthFlowCancelledError();

			// Get and validate the user's pubkey from the bunker (nips#2227 identity pinning)
			const pubkey = await withBunkerRpcTimeout(bunker.getPublicKey(), 'getPublicKey');
			if (generation !== authGeneration) throw new AuthFlowCancelledError();
			if (typeof pubkey !== 'string' || !HEX_PUBKEY_PATTERN.test(pubkey)) {
				throw new Error('Bunker returned an invalid user public key');
			}
			if (options.expectedUserPubkey && pubkey !== options.expectedUserPubkey) {
				throw new Error(
					'Bunker returned a different user public key than expected; re-authentication is required',
				);
			}

			// Persist only the reusable pointer and pinned user pubkey. Never retain a one-time `secret=` value.
			if (isSecureStorageAvailable()) {
				const serializedConnection = serializeBunkerConnection({
					pubkey: bunker.bp.pubkey,
					relays: validateBunkerRelayUrls(bunker.bp.relays),
					userPubkey: pubkey,
				});
				if (generation !== authGeneration) throw new AuthFlowCancelledError();
				await secureStore(BUNKER_CONNECTION_KEY, serializedConnection);
				if (generation !== authGeneration) {
					secureRemove(BUNKER_CONNECTION_KEY);
					if (storedNewLocalKey) secureRemove(BUNKER_LOCAL_KEY);
					throw new AuthFlowCancelledError();
				}
				secureRemove(LEGACY_BUNKER_URI_KEY);
				clearCompetingCredentials('bunker');
			}

			activeBunkerSigner = bunker;
			activeBunkerPool = pool;
			activeBunkerLocalKey = localSecretKey;
			keepLocalKey = true;

			authState = {
				method: 'bunker',
				pubkey,
				isConnected: true,
				error: null,
				profile: null,
			};

			loadProfileFromEventStore(pubkey);

			return true;
		} catch (error) {
			pool.beginClose();
			if (bunker) {
				try {
					await bunker.close();
				} catch {
					// Ignore cleanup errors
				}
			}
			pool.destroy();
			if (error instanceof AuthFlowCancelledError) {
				return false;
			}
			throw error;
		}
	} catch (err) {
		if (generation === authGeneration) {
			const message = err instanceof Error ? err.message : 'Failed to connect to bunker';
			authState.error = message;
		}
		return false;
	} finally {
		if (!keepLocalKey && localSecretKey) {
			localSecretKey.fill(0);
		}
	}
}

/**
 * Disconnect and clear auth state
 */
export async function disconnect(): Promise<void> {
	authGeneration += 1;
	activeProfileSubscription?.unsubscribe();
	activeProfileSubscription = null;

	// Clean up bunker connection, pool, and zero local client key
	await teardownActiveBunker();

	// Also ensure secret store subscriptions and cached key material are purged
	try {
		const { unsubscribeFromSecrets } = await import('./secrets.svelte');
		unsubscribeFromSecrets();
	} catch {
		// Ignore if secrets store is mocked or unavailable in isolated unit tests
	}

	let storageError: string | null = null;
	try {
		await secureClearAll();
	} catch (error) {
		storageError = error instanceof Error ? error.message : 'Secure storage cleanup failed';
	} finally {
		authState = {
			method: 'none',
			pubkey: null,
			isConnected: false,
			error: storageError,
			profile: null,
		};
	}
}

/**
 * Get current auth state (reactive)
 */
export function getAuthState(): AuthState {
	return authState;
}

/**
 * Clear any auth error
 */
export function clearError(): void {
	authState.error = null;
}

/**
 * Try to restore auth from secure storage (nsec or bunker)
 */
export async function restoreAuth(): Promise<boolean> {
	const generation = authGeneration;
	try {
		if (authState.isConnected) {
			return true;
		}
		if (!isSecureStorageAvailable()) {
			return false;
		}

		// First check for securely stored nsec
		const storedNsec = await secureRetrieve(NSEC_STORAGE_KEY);
		if (generation !== authGeneration || authState.isConnected) return false;
		if (storedNsec) {
			return connectWithNsec(storedNsec);
		}

		const storedConnection = await secureRetrieve(BUNKER_CONNECTION_KEY);
		if (generation !== authGeneration || authState.isConnected) return false;
		if (storedConnection) {
			const parsed = parseStoredBunkerConnection(storedConnection);
			if (!parsed) {
				secureRemove(BUNKER_CONNECTION_KEY);
				return false;
			}
			return connectWithBunker(
				bunkerConnectionToUri(parsed),
				parsed.userPubkey ? { expectedUserPubkey: parsed.userPubkey } : {},
			);
		}

		// One-release migration for legacy records. Sanitize before reconnecting.
		const legacyUri = await secureRetrieve(LEGACY_BUNKER_URI_KEY);
		if (generation !== authGeneration || authState.isConnected) return false;
		if (legacyUri) {
			secureRemove(LEGACY_BUNKER_URI_KEY);
			let pointer: BunkerPointer | null;
			try {
				pointer = await parseBunkerInput(legacyUri);
			} catch {
				return false;
			}
			if (generation !== authGeneration || authState.isConnected) return false;
			if (!pointer) return false;
			await secureStore(BUNKER_CONNECTION_KEY, serializeBunkerConnection(pointer));
			if (generation !== authGeneration || authState.isConnected) {
				secureRemove(BUNKER_CONNECTION_KEY);
				return false;
			}
			const connected = await connectWithBunker(
				bunkerConnectionToUri({
					version: 1,
					bunkerPubkey: pointer.pubkey,
					relays: pointer.relays,
				}),
			);
			if (!connected && authGeneration === generation + 1) {
				secureRemove(BUNKER_CONNECTION_KEY);
			}
			return connected;
		}

		// If nothing stored, don't auto-connect (require explicit action)
		return false;
	} finally {
		authRestorationAttempted = true;
	}
}

/**
 * Check if auth restoration has been attempted
 * Used to differentiate between "not connected yet" and "definitely not logged in"
 */
export function isAuthRestorationAttempted(): boolean {
	return authRestorationAttempted;
}

/**
 * Get the raw private key for encryption operations.
 * Only available when using nsec authentication.
 *
 * @returns The private key as Uint8Array, or null if not available
 */
export async function getPrivateKey(): Promise<Uint8Array | null> {
	if (authState.method !== 'nsec' || !authState.isConnected || !authState.pubkey) {
		return null;
	}

	const generation = authGeneration;
	const expectedPubkey = authState.pubkey;
	const storedNsec = await secureRetrieve(NSEC_STORAGE_KEY);
	if (
		!storedNsec ||
		generation !== authGeneration ||
		authState.method !== 'nsec' ||
		!authState.isConnected ||
		authState.pubkey !== expectedPubkey
	) {
		return null;
	}

	return parseNsec(storedNsec);
}

/**
 * Check if the current auth method supports NIP-59 Gift Wrap encryption.
 *
 * Supports:
 * - nsec: Direct private key access
 * - NIP-07: Browser extension with nip44 support
 * - bunker: Remote signer with nip44 support
 *
 * @returns true if Gift Wrap encryption is supported
 */
export function supportsEncryption(): boolean {
	if (authState.method === 'nsec') {
		return true;
	}

	if (authState.method === 'nip07' && hasNip44Capabilities(window.nostr)) {
		return true;
	}

	if (authState.method === 'bunker' && activeBunkerSigner) {
		return true;
	}

	return false;
}

/**
 * Get NIP-44 encrypt function for the current auth method.
 * Used for signer-based Gift Wrap encryption.
 *
 * @returns Encrypt function or null if not supported
 */
export function getEncryptFn(): ((pubkey: string, plaintext: string) => Promise<string>) | null {
	if (authState.isConnected && authState.method === 'nip07' && window.nostr?.nip44) {
		const generation = authGeneration;
		return (pubkey: string, plaintext: string) => {
			if (
				generation !== authGeneration ||
				!authState.isConnected ||
				authState.method !== 'nip07' ||
				!window.nostr?.nip44
			) {
				return Promise.reject(new Error('NIP-07 session ended'));
			}
			return window.nostr.nip44.encrypt(pubkey, plaintext);
		};
	}

	if (authState.isConnected && authState.method === 'bunker' && activeBunkerSigner) {
		const generation = authGeneration;
		const signer = activeBunkerSigner;
		return (pubkey: string, plaintext: string) => {
			if (
				generation !== authGeneration ||
				!authState.isConnected ||
				authState.method !== 'bunker' ||
				activeBunkerSigner !== signer
			) {
				return Promise.reject(new Error('Bunker session ended'));
			}
			return withBunkerRpcTimeout(signer.nip44Encrypt(pubkey, plaintext), 'nip44Encrypt');
		};
	}

	// nsec doesn't need this - it uses the direct wrapSecrets function
	return null;
}

/**
 * Get NIP-44 decrypt function for the current auth method.
 * Used for signer-based Gift Wrap decryption.
 *
 * @returns Decrypt function or null if not supported
 */
export function getDecryptFn(): ((pubkey: string, ciphertext: string) => Promise<string>) | null {
	if (authState.isConnected && authState.method === 'nip07' && window.nostr?.nip44) {
		const generation = authGeneration;
		return (pubkey: string, ciphertext: string) => {
			if (
				generation !== authGeneration ||
				!authState.isConnected ||
				authState.method !== 'nip07' ||
				!window.nostr?.nip44
			) {
				return Promise.reject(new Error('NIP-07 session ended'));
			}
			return window.nostr.nip44.decrypt(pubkey, ciphertext);
		};
	}

	if (authState.isConnected && authState.method === 'bunker' && activeBunkerSigner) {
		const generation = authGeneration;
		const signer = activeBunkerSigner;
		return (pubkey: string, ciphertext: string) => {
			if (
				generation !== authGeneration ||
				!authState.isConnected ||
				authState.method !== 'bunker' ||
				activeBunkerSigner !== signer
			) {
				return Promise.reject(new Error('Bunker session ended'));
			}
			return withBunkerRpcTimeout(signer.nip44Decrypt(pubkey, ciphertext), 'nip44Decrypt');
		};
	}

	// nsec doesn't need this - it uses the direct unwrapGiftWrap function
	return null;
}

/**
 * Sign an event using the current authentication method
 *
 * For NIP-07: Uses the browser extension to sign
 * For nsec: Signs locally using nostr-tools
 * For bunker: Uses the remote NIP-46 signer
 *
 * @param event - The unsigned event to sign (must have kind, tags, content)
 * @returns The signed event with id, pubkey, created_at, and sig
 */
export async function signEvent(event: EventTemplate): Promise<SignedEvent> {
	if (!authState.isConnected || !authState.pubkey) {
		throw new Error('Not authenticated');
	}

	const generation = authGeneration;

	// Ensure event has created_at
	const eventWithTimestamp = {
		...event,
		created_at: event.created_at ?? Math.floor(Date.now() / 1000),
	};

	if (authState.method === 'nip07') {
		// Use NIP-07 browser extension
		if (!window.nostr) {
			throw new Error('NIP-07 extension not available');
		}
		return await window.nostr.signEvent(eventWithTimestamp);
	}

	if (authState.method === 'nsec') {
		// Sign locally using stored nsec
		const storedNsec = await secureRetrieve(NSEC_STORAGE_KEY);
		if (
			!storedNsec ||
			generation !== authGeneration ||
			!authState.isConnected ||
			authState.method !== 'nsec'
		) {
			throw new Error('Private key not found in secure storage');
		}

		const secretKey = parseNsec(storedNsec);
		try {
			// Use nostr-tools finalizeEvent which adds id, pubkey, and sig
			const signedEvent = finalizeEvent(eventWithTimestamp, secretKey);
			return signedEvent as SignedEvent;
		} finally {
			secretKey.fill(0);
		}
	}

	if (authState.method === 'bunker') {
		// Use NIP-46 bunker for remote signing
		const signer = activeBunkerSigner;
		if (!signer) {
			throw new Error('Bunker connection not available');
		}

		const signedEvent = await withBunkerRpcTimeout(
			signer.signEvent(eventWithTimestamp),
			'signEvent',
		);
		return signedEvent as SignedEvent;
	}

	throw new Error('No valid authentication method available');
}
