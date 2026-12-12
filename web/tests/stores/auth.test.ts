import {
	bunkerConnectionToUri,
	disconnect,
	getAuthState,
	hasNip44Capabilities,
	loadProfileFromEventStore,
	serializeBunkerConnection,
	validateBunkerRelayUrls,
} from '$lib/stores/auth.svelte';
import { disconnect as disconnectRelays, eventStore } from '$lib/stores/nostr.svelte';
import { secureRetrieve, secureStore } from '$lib/stores/secure-storage';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { beforeEach, describe, expect, it } from 'vitest';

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
