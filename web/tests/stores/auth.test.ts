import {
	bunkerConnectionToUri,
	connectWithNip07,
	connectWithNsec,
	disconnect,
	getAuthState,
	getDecryptFn,
	getEncryptFn,
	hasNip44Capabilities,
	loadProfileFromEventStore,
	restoreAuth,
	serializeBunkerConnection,
	signEvent,
	validateBunkerRelayUrls,
	withBunkerRpcTimeout,
} from '$lib/stores/auth.svelte';
import { disconnect as disconnectRelays, eventStore } from '$lib/stores/nostr.svelte';
import { secureRetrieve, secureStore } from '$lib/stores/secure-storage';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock sessionStorage
const sessionStorageMock = (() => {
	let store: Record<string, string> = {};
	return {
		getItem: (key: string) => store[key] || null,
		setItem: (key: string, value: string) => {
			store[key] = value;
		},
		removeItem: (key: string) => {
			delete store[key];
		},
		clear: () => {
			store = {};
		},
		key: (index: number) => Object.keys(store)[index] ?? null,
		get length() {
			return Object.keys(store).length;
		},
	};
})();

Object.defineProperty(global, 'sessionStorage', {
	value: sessionStorageMock,
});

describe('Auth Store - nsec validation', () => {
	beforeEach(() => {
		sessionStorageMock.clear();
	});

	describe('nsec format validation', () => {
		it('valid nsec decodes successfully', () => {
			// Generate a valid test nsec
			const sk = generateSecretKey();
			const nsec = nip19.nsecEncode(sk);

			// Verify it starts with nsec1
			expect(nsec.startsWith('nsec1')).toBe(true);

			// Verify it decodes back
			const decoded = nip19.decode(nsec);
			expect(decoded.type).toBe('nsec');
			expect(decoded.data).toEqual(sk);
		});

		it('invalid nsec throws on decode', () => {
			expect(() => nip19.decode('nsec1invalid')).toThrow();
		});

		it('empty string throws on decode', () => {
			expect(() => nip19.decode('')).toThrow();
		});

		it('random string throws on decode', () => {
			expect(() => nip19.decode('not-a-valid-key')).toThrow();
		});

		it('npub is not a valid nsec', () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);
			const npub = nip19.npubEncode(pubkey);

			const decoded = nip19.decode(npub);
			expect(decoded.type).toBe('npub');
			expect(decoded.type).not.toBe('nsec');
		});
	});

	describe('key derivation', () => {
		it('derives pubkey from secret key', () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);

			// Pubkey should be 64 hex chars
			expect(pubkey).toMatch(/^[0-9a-f]{64}$/);
		});

		it('same secret key always produces same pubkey', () => {
			const sk = generateSecretKey();
			const pubkey1 = getPublicKey(sk);
			const pubkey2 = getPublicKey(sk);

			expect(pubkey1).toBe(pubkey2);
		});

		it('different secret keys produce different pubkeys', () => {
			const sk1 = generateSecretKey();
			const sk2 = generateSecretKey();
			const pubkey1 = getPublicKey(sk1);
			const pubkey2 = getPublicKey(sk2);

			expect(pubkey1).not.toBe(pubkey2);
		});
	});

	describe('sessionStorage mock', () => {
		it('stores and retrieves values', () => {
			sessionStorageMock.setItem('test_key', 'test_value');
			expect(sessionStorageMock.getItem('test_key')).toBe('test_value');
		});

		it('returns null for non-existent keys', () => {
			expect(sessionStorageMock.getItem('non_existent')).toBeNull();
		});

		it('removes values', () => {
			sessionStorageMock.setItem('to_remove', 'value');
			sessionStorageMock.removeItem('to_remove');
			expect(sessionStorageMock.getItem('to_remove')).toBeNull();
		});

		it('clears all values', () => {
			sessionStorageMock.setItem('key1', 'value1');
			sessionStorageMock.setItem('key2', 'value2');
			sessionStorageMock.clear();
			expect(sessionStorageMock.getItem('key1')).toBeNull();
			expect(sessionStorageMock.getItem('key2')).toBeNull();
		});
	});
});

describe('Auth Store - capabilities and bunker persistence', () => {
	it('requires both NIP-44 encrypt and decrypt capabilities', () => {
		expect(hasNip44Capabilities(undefined)).toBe(false);
		expect(hasNip44Capabilities({ nip44: { encrypt: async () => 'ciphertext' } })).toBe(false);
		expect(hasNip44Capabilities({ nip44: { decrypt: async () => 'plaintext' } })).toBe(false);
		expect(
			hasNip44Capabilities({
				nip44: {
					encrypt: async () => 'ciphertext',
					decrypt: async () => 'plaintext',
				},
			}),
		).toBe(true);
	});

	it('serializes a bunker pointer without its one-time pairing secret', () => {
		const serialized = serializeBunkerConnection({
			pubkey: 'a'.repeat(64),
			relays: ['wss://relay.example'],
			secret: 'pairing-secret',
		});
		expect(serialized).not.toContain('pairing-secret');
		expect(JSON.parse(serialized)).toEqual({
			version: 1,
			bunkerPubkey: 'a'.repeat(64),
			relays: ['wss://relay.example'],
		});
	});

	it('reconstructs a sanitized URI without a secret query parameter', () => {
		const uri = bunkerConnectionToUri({
			version: 1,
			bunkerPubkey: 'a'.repeat(64),
			relays: ['wss://relay.example'],
		});
		expect(uri).toContain('bunker://');
		expect(uri).toContain('relay=');
		expect(uri).not.toContain('secret=');
	});

	it('derives valid profile metadata from the shared EventStore', () => {
		const secretKey = generateSecretKey();
		const pubkey = getPublicKey(secretKey);
		loadProfileFromEventStore(pubkey);
		eventStore.add(
			finalizeEvent(
				{
					kind: 0,
					created_at: Math.floor(Date.now() / 1000),
					tags: [],
					content: JSON.stringify({ name: 'Configured Relay User', picture: 42 }),
				},
				secretKey,
			),
		);

		expect(getAuthState().profile).toEqual({ name: 'Configured Relay User' });
	});

	it('keeps profile updates bound to the cleared shared store after relay reconnect', () => {
		const secretKey = generateSecretKey();
		const pubkey = getPublicKey(secretKey);
		loadProfileFromEventStore(pubkey);
		eventStore.add(
			finalizeEvent(
				{
					kind: 0,
					created_at: 1,
					tags: [],
					content: JSON.stringify({ name: 'Before reconnect' }),
				},
				secretKey,
			),
		);
		disconnectRelays();
		eventStore.add(
			finalizeEvent(
				{
					kind: 0,
					created_at: 2,
					tags: [],
					content: JSON.stringify({ name: 'After reconnect' }),
				},
				secretKey,
			),
		);

		expect(getAuthState().profile).toEqual({ name: 'After reconnect' });
	});

	it('full disconnect clears encrypted session data and the browser key', async () => {
		await secureStore('logout-test', 'secret-value');
		expect(await secureRetrieve('logout-test')).toBe('secret-value');
		await disconnect();
		expect(await secureRetrieve('logout-test')).toBeNull();
	});
});

describe('Auth Store - NIP-19 encoding', () => {
	it('encodes and decodes nsec correctly', () => {
		const sk = generateSecretKey();
		const nsec = nip19.nsecEncode(sk);
		const decoded = nip19.decode(nsec);

		expect(decoded.type).toBe('nsec');
		expect(decoded.data).toEqual(sk);
	});

	it('encodes and decodes npub correctly', () => {
		const sk = generateSecretKey();
		const pubkey = getPublicKey(sk);
		const npub = nip19.npubEncode(pubkey);
		const decoded = nip19.decode(npub);

		expect(decoded.type).toBe('npub');
		expect(decoded.data).toBe(pubkey);
	});

	it('npub and nsec have different prefixes', () => {
		const sk = generateSecretKey();
		const pubkey = getPublicKey(sk);
		const nsec = nip19.nsecEncode(sk);
		const npub = nip19.npubEncode(pubkey);

		expect(nsec.startsWith('nsec1')).toBe(true);
		expect(npub.startsWith('npub1')).toBe(true);
	});

	it('validates bunker relay URLs and pins userPubkey in serialized bunker connections', () => {
		expect(validateBunkerRelayUrls(['wss://relay.damus.io', 'ws://localhost:8080'])).toEqual([
			'wss://relay.damus.io/',
			'ws://localhost:8080/',
		]);
		expect(() => validateBunkerRelayUrls(['ws://attacker.example'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://10.0.0.1/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['https://evil.example'])).toThrow();

		const serialized = serializeBunkerConnection({
			pubkey: 'a'.repeat(64),
			relays: ['wss://relay.damus.io/'],
			secret: 'one-time-secret',
			userPubkey: 'b'.repeat(64),
		});
		const parsed = JSON.parse(serialized);
		expect(parsed.userPubkey).toBe('b'.repeat(64));
		expect(parsed.secret).toBeUndefined();
	});
});

describe('Auth Store - security hardening (X-767c32298a, X-61723a257f, F-7ab91d3564, X-4452b40a86)', () => {
	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		delete (window as { nostr?: unknown }).nostr;
		await disconnect();
		sessionStorageMock.clear();
	});

	it('rejects IPv4-mapped IPv6, CGNAT, and 0.0.0.0/8 bunker relay URLs (F-7ab91d3564)', () => {
		expect(() => validateBunkerRelayUrls(['wss://[::ffff:169.254.169.254]/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://[::ffff:10.0.0.1]/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://100.64.0.1/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://100.127.255.254/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://0.0.0.1/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://[fc00::1]/'])).toThrow();
		expect(() => validateBunkerRelayUrls(['wss://[fe80::1]/'])).toThrow();
	});

	it('times out stalled bunker RPC calls and cleans up timers (X-61723a257f)', async () => {
		vi.useFakeTimers();
		const stalled = withBunkerRpcTimeout(new Promise<never>(() => {}), 'connect', 30_000);
		const assertion = expect(stalled).rejects.toThrow('Bunker connect timed out after 30000ms');
		await vi.advanceTimersByTimeAsync(30_000);
		await assertion;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('prevents stale NIP-07 login from resurrecting a logged-out session or overwriting a newer login (X-767c32298a)', async () => {
		let resolvePubkey: ((pubkey: string) => void) | undefined;
		const pubkeyA = 'a'.repeat(64);
		const getPublicKeySpy = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					resolvePubkey = resolve;
				}),
		);
		(window as { nostr?: unknown }).nostr = {
			getPublicKey: getPublicKeySpy,
			signEvent: vi.fn(),
			nip44: {
				encrypt: vi.fn(async () => 'enc'),
				decrypt: vi.fn(async () => 'dec'),
			},
		};

		const staleConnect = connectWithNip07();
		await vi.waitFor(() => expect(getPublicKeySpy).toHaveBeenCalledTimes(1));
		await disconnect();
		resolvePubkey?.(pubkeyA);
		expect(await staleConnect).toBe(false);
		expect(getAuthState().isConnected).toBe(false);
		expect(getAuthState().pubkey).toBeNull();
	});

	it('clears competing stored credentials when switching auth methods and guards stale NIP-07 closures (X-767c32298a, X-92b40e2f63)', async () => {
		const sk = generateSecretKey();
		const nsec = nip19.nsecEncode(sk);
		expect(await connectWithNsec(nsec)).toBe(true);
		expect(await secureRetrieve('sk')).toBe(nsec);

		const nip07Pubkey = 'b'.repeat(64);
		(window as { nostr?: unknown }).nostr = {
			getPublicKey: async () => nip07Pubkey,
			signEvent: vi.fn(),
			nip44: {
				encrypt: vi.fn(async () => 'enc'),
				decrypt: vi.fn(async () => 'dec'),
			},
		};
		expect(await connectWithNip07()).toBe(true);
		// Competing nsec key must be removed from sessionStorage
		expect(await secureRetrieve('sk')).toBeNull();

		const encFn = getEncryptFn();
		const decFn = getDecryptFn();
		expect(encFn).not.toBeNull();
		expect(decFn).not.toBeNull();

		await disconnect();
		await expect(encFn!(nip07Pubkey, 'secret')).rejects.toThrow('session ended');
		await expect(decFn!(nip07Pubkey, 'cipher')).rejects.toThrow('session ended');
	});

	it('zeroes decoded nsec key buffer in connectWithNsec and signEvent (X-4452b40a86)', async () => {
		const sk = generateSecretKey();
		const nsec = nip19.nsecEncode(sk);
		const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');

		expect(await connectWithNsec(nsec)).toBe(true);
		expect(fillSpy).toHaveBeenCalledWith(0);

		fillSpy.mockClear();
		const signed = await signEvent({ kind: 1, tags: [], content: 'hello' });
		expect(signed.pubkey).toBe(getPublicKey(sk));
		expect(fillSpy).toHaveBeenCalledWith(0);
	});

	it('does not overwrite an already connected session during restoreAuth (X-767c32298a)', async () => {
		const skA = generateSecretKey();
		const skB = generateSecretKey();
		await secureStore('sk', nip19.nsecEncode(skA));
		expect(await connectWithNsec(nip19.nsecEncode(skB))).toBe(true);
		expect(getAuthState().pubkey).toBe(getPublicKey(skB));
		expect(await restoreAuth()).toBe(true);
		expect(getAuthState().pubkey).toBe(getPublicKey(skB));
	});
});
