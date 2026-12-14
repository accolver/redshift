// @vitest-environment jsdom

import type { SecretHistoryObservation } from '@redshift/crypto';
import { unwrapGiftWrap, wrapSecrets } from '@redshift/crypto';
import type { NostrEvent } from 'nostr-tools';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockState } = vi.hoisted(() => ({
	mockState: {
		privateKey: new Uint8Array(32) as Uint8Array,
		pubkey: '',
		method: 'nsec' as 'nsec' | 'nip07' | 'bunker' | 'none',
		isConnected: true,
		decryptFn: null as ((pubkey: string, ciphertext: string) => Promise<string>) | null,
		encryptFn: null as ((pubkey: string, plaintext: string) => Promise<string>) | null,
		getPrivateKeyDelay: null as (() => Promise<Uint8Array | null>) | null,
		ingestionHalted: false,
		ingestionHaltReason: null as string | null,
		history: {
			versions: [],
			observedEvents: 0,
			truncated: false,
		} as SecretHistoryObservation,
		events: [] as NostrEvent[],
		refreshEvents: null as NostrEvent[] | null,
		published: [] as NostrEvent[],
	},
}));

vi.mock('$lib/models/gift-wrap-secrets', async () => {
	const { of } = await import('rxjs');
	return {
		clearDecryptionCache: vi.fn(),
		createSharedDecryptionPipeline: vi.fn(() => of([])),
		GiftWrapSecretsModel: vi.fn(() => of([])),
		AllGiftWrapSecretsModel: vi.fn(() => of(new Map())),
		GiftWrapHistoryModel: vi.fn(() => of(structuredClone(mockState.history))),
		boundRedshiftHistoryEvents: vi.fn((events: NostrEvent[]) => ({
			events,
			observedEvents: events.length,
			truncated: false,
		})),
	};
});

vi.mock('$lib/stores/auth.svelte', () => ({
	getAuthState: () => ({
		isConnected: mockState.isConnected,
		pubkey: mockState.isConnected ? mockState.pubkey : null,
		method: mockState.isConnected ? mockState.method : 'none',
	}),
	getPrivateKey: async () => {
		if (mockState.getPrivateKeyDelay) return mockState.getPrivateKeyDelay();
		return mockState.isConnected && mockState.method === 'nsec'
			? mockState.privateKey.slice()
			: null;
	},
	getDecryptFn: () => (mockState.isConnected ? mockState.decryptFn : null),
	getEncryptFn: () => (mockState.isConnected ? mockState.encryptFn : null),
	signEvent: vi.fn(),
	supportsEncryption: () => mockState.isConnected && mockState.method !== 'none',
}));

vi.mock('$lib/stores/nostr.svelte', () => ({
	eventStore: {
		database: {
			getByFilters: () => mockState.events,
		},
	},
	isRelayIngestionHalted: () => mockState.ingestionHalted,
	getRelayIngestionHaltReason: () => mockState.ingestionHaltReason,
	refreshRedshiftEvents: vi.fn(async () => {
		if (mockState.refreshEvents) mockState.events = [...mockState.refreshEvents];
		return { observedEvents: mockState.events.length, truncated: false };
	}),
	publishEvent: vi.fn(async (event: NostrEvent) => {
		mockState.published.push(event);
		mockState.events.push(event);
		return {
			eventId: event.id,
			required: 1,
			accepted: ['wss://relay.test/'],
			failed: [],
			outcomes: [{ relay: 'wss://relay.test/', state: 'accepted' }],
		};
	}),
}));

import {
	SecretHistoryConflictError,
	getAllEnvSecretsState,
	getMissingSecretsState,
	getSecretHistoryState,
	getSecretsState,
	restoreSecretHistoryVersion,
	setSecret,
	setSecretToMultipleEnvs,
	subscribeToSecrets,
	unsubscribeFromSecrets,
} from '$lib/stores/secrets.svelte';

function historyFixture() {
	const current = wrapSecrets({ API_KEY: 'current' }, mockState.privateKey, 'project|dev', {
		createdAt: 103,
	});
	const older = wrapSecrets(
		{ API_KEY: 'older', OLD_ONLY: 'yes' },
		mockState.privateKey,
		'project|dev',
		{
			createdAt: 102,
		},
	);
	const tombstone = wrapSecrets({}, mockState.privateKey, 'project|dev', { createdAt: 101 });
	const observation: SecretHistoryObservation = {
		versions: [
			{
				eventId: current.event.id,
				createdAt: current.rumor.created_at,
				dTag: 'project|dev',
				secrets: { API_KEY: 'current' },
				current: true,
				tombstone: false,
			},
			{
				eventId: older.event.id,
				createdAt: older.rumor.created_at,
				dTag: 'project|dev',
				secrets: { API_KEY: 'older', OLD_ONLY: 'yes' },
				current: false,
				tombstone: false,
			},
			{
				eventId: tombstone.event.id,
				createdAt: tombstone.rumor.created_at,
				dTag: 'project|dev',
				secrets: {},
				current: false,
				tombstone: true,
			},
		],
		observedEvents: 3,
		truncated: false,
	};
	return { current, older, tombstone, observation };
}

beforeEach(() => {
	mockState.privateKey = generateSecretKey();
	mockState.pubkey = getPublicKey(mockState.privateKey);
	mockState.method = 'nsec';
	mockState.isConnected = true;
	mockState.decryptFn = null;
	mockState.encryptFn = null;
	mockState.getPrivateKeyDelay = null;
	mockState.ingestionHalted = false;
	mockState.ingestionHaltReason = null;
	mockState.events = [];
	mockState.refreshEvents = null;
	mockState.published = [];
	mockState.history = { versions: [], observedEvents: 0, truncated: false };
	unsubscribeFromSecrets();
});

afterEach(() => {
	unsubscribeFromSecrets();
	vi.clearAllMocks();
});

describe('secret history store', () => {
	it('keeps observed history ephemeral and clears it on unsubscribe', async () => {
		const { observation } = historyFixture();
		mockState.history = observation;
		await subscribeToSecrets('project', 'dev', ['dev']);
		expect(getSecretHistoryState().observation.versions.map(({ eventId }) => eventId)).toEqual(
			observation.versions.map(({ eventId }) => eventId),
		);
		expect(getSecretHistoryState().isLoading).toBe(false);
		const replacement = structuredClone(observation);
		replacement.versions = [
			{
				...replacement.versions[0]!,
				eventId: 'e'.repeat(64),
				dTag: 'other|prod',
			},
		];
		mockState.history = replacement;
		await subscribeToSecrets('other', 'prod', ['prod']);
		expect(getSecretHistoryState().observation.versions.map(({ eventId }) => eventId)).toEqual([
			'e'.repeat(64),
		]);
		expect(getSecretHistoryState().observation.versions).not.toContainEqual(
			expect.objectContaining({ eventId: observation.versions[0]!.eventId }),
		);
		unsubscribeFromSecrets();
		expect(getSecretHistoryState().observation.versions).toEqual([]);
		expect(getSecretHistoryState().conflict).toBeNull();
	});

	it('detects a refreshed current-version conflict and requires explicit overwrite', async () => {
		const { current, older, observation } = historyFixture();
		mockState.history = observation;
		mockState.events = [current.event];
		await subscribeToSecrets('project', 'dev', ['dev']);
		const concurrent = wrapSecrets({ CONCURRENT: 'new' }, mockState.privateKey, 'project|dev', {
			createdAt: 104,
		});
		mockState.refreshEvents = [concurrent.event];

		await expect(
			restoreSecretHistoryVersion(older.event.id, current.event.id),
		).rejects.toBeInstanceOf(SecretHistoryConflictError);
		expect(mockState.published).toEqual([]);
		expect(getSecretHistoryState().conflict).toEqual({
			expectedEventId: current.event.id,
			observedEventId: concurrent.event.id,
		});

		const restored = await restoreSecretHistoryVersion(older.event.id, current.event.id, true);
		expect(restored).not.toBeNull();
		const result = unwrapGiftWrap(restored!, mockState.privateKey);
		expect(result.secrets).toEqual({ API_KEY: 'older', OLD_ONLY: 'yes' });
		expect(result.createdAt).toBeGreaterThan(concurrent.rumor.created_at);
		expect(mockState.published.map(({ id }) => id)).toEqual([restored!.id]);
	});

	it('restores an authenticated tombstone as a newer logical deletion', async () => {
		const { current, tombstone, observation } = historyFixture();
		mockState.history = observation;
		mockState.events = [current.event];
		mockState.refreshEvents = [current.event];
		await subscribeToSecrets('project', 'dev', ['dev']);
		const restored = await restoreSecretHistoryVersion(tombstone.event.id, current.event.id);
		const result = unwrapGiftWrap(restored!, mockState.privateKey);
		expect(result.secrets).toEqual({});
		expect(result.createdAt).toBeGreaterThan(current.rumor.created_at);
	});

	it('rejects reserved and syntactically invalid secret keys in setSecret and setSecretToMultipleEnvs (X-13f57eb509)', async () => {
		await subscribeToSecrets('project', 'dev', ['dev', 'prod']);
		await expect(setSecret('PATH', '/evil')).rejects.toThrow('reserved');
		await expect(setSecret('LD_PRELOAD', '/tmp/x.so')).rejects.toThrow('reserved');
		await expect(setSecret('NODE_OPTIONS', '--require=/tmp/x.js')).rejects.toThrow('reserved');
		await expect(setSecret('BASH_FUNC_foo', '() {}')).rejects.toThrow('reserved');
		await expect(setSecret('BAD=KEY\nINJECT=1', 'val')).rejects.toThrow('letter or underscore');
		await expect(setSecret('VALID_KEY', 'null\0byte')).rejects.toThrow('null bytes');
		await expect(
			setSecretToMultipleEnvs('project', 'HOME', '/evil', ['dev', 'prod']),
		).rejects.toThrow('reserved');
		expect(mockState.published).toEqual([]);
	});

	it('skips unsolicited kind-1059 deterministic NIP-44 crypto failures during NIP-07/NIP-46 writes (F-b13bc4886f)', async () => {
		const { finalizeEvent } = await import('nostr-tools/pure');
		const { nip44 } = await import('nostr-tools');
		mockState.method = 'nip07';
		const realKey = mockState.privateKey;
		const strangerKey = generateSecretKey();

		// Valid NIP-44 ciphertext encrypted to a different recipient -> signer throws deterministic invalid MAC
		const unencryptedToVictim = nip44.v2.encrypt(
			'spam payload',
			nip44.v2.utils.getConversationKey(strangerKey, getPublicKey(strangerKey)),
		);
		const spamEvent = finalizeEvent(
			{
				kind: 1059,
				created_at: Math.floor(Date.now() / 1000),
				tags: [
					['p', mockState.pubkey],
					['t', 'redshift-secrets'],
				],
				content: unencryptedToVictim,
			},
			strangerKey,
		) as NostrEvent;

		const malformedOuter = finalizeEvent(
			{
				kind: 1059,
				created_at: Math.floor(Date.now() / 1000),
				tags: [['t', 'redshift-secrets']], // Missing p tag
				content: 'not-even-nip44',
			},
			strangerKey,
		) as NostrEvent;

		const decryptSpy = vi.fn(async (pubkey: string, ciphertext: string) => {
			return nip44.v2.decrypt(ciphertext, nip44.v2.utils.getConversationKey(realKey, pubkey));
		});
		mockState.decryptFn = decryptSpy;
		mockState.encryptFn = async (pubkey: string, plaintext: string) =>
			nip44.v2.encrypt(plaintext, nip44.v2.utils.getConversationKey(realKey, pubkey));
		const { signEvent } = await import('$lib/stores/auth.svelte');
		vi.mocked(signEvent).mockImplementation(
			async (evt) =>
				finalizeEvent(
					{ ...evt, created_at: evt.created_at ?? Math.floor(Date.now() / 1000) },
					realKey,
				) as never,
		);

		mockState.events = [malformedOuter, spamEvent];
		await subscribeToSecrets('project', 'dev', ['dev']);

		// Should succeed despite spamEvent failing NIP-44 MAC and malformedOuter lacking shape
		await setSecret('SAFE_KEY', 'safe_value');
		expect(mockState.published).toHaveLength(1);
		// Malformed outer event was filtered before invoking signer
		expect(decryptSpy).toHaveBeenCalledTimes(1);

		// Transport/timeout error from remote signer MUST still fail closed
		mockState.decryptFn = vi.fn(async () => {
			throw new Error('Bunker nip44Decrypt timed out after 30000ms');
		});
		await expect(setSecret('ANOTHER_KEY', 'val')).rejects.toThrow(
			'Remote signer decryption failed',
		);
	});

	it('cancels in-flight subscribeToSecrets on unsubscribe and zeroes key bytes (X-92b40e2f63, X-b80d8791db)', async () => {
		let resolveKey!: (key: Uint8Array) => void;
		const keyCopy = mockState.privateKey.slice();
		mockState.getPrivateKeyDelay = () =>
			new Promise<Uint8Array>((resolve) => {
				resolveKey = resolve;
			});

		const pending = subscribeToSecrets('project', 'dev', ['dev']);
		// User logs out / unmounts before getPrivateKey resolves
		unsubscribeFromSecrets();
		resolveKey(keyCopy);
		await pending;

		// Key bytes must have been zeroed and plaintext state cleared
		expect(keyCopy.every((byte) => byte === 0)).toBe(true);
		expect(getSecretsState().secrets).toEqual([]);
		expect(getMissingSecretsState().missing).toEqual([]);
		expect(getAllEnvSecretsState().size).toBe(0);
	});

	it('blocks secret writes and observation when relay ingestion is halted (X-f4c47a7257)', async () => {
		await subscribeToSecrets('project', 'dev', ['dev']);
		mockState.ingestionHalted = true;
		mockState.ingestionHaltReason = 'Relay observation halted';
		await expect(setSecret('API_KEY', 'value')).rejects.toThrow('Relay observation halted');
		expect(mockState.published).toEqual([]);
	});
});
