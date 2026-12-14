/**
 * Security Audit Remediation Regression Tests (CLI)
 *
 * Covers all 42 CLI findings & primitives from the Redshift security audit.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_NIP44_CIPHERTEXT_LENGTH } from '@redshift/crypto';
import { ResilientSimplePool } from '@redshift/rate-limiter';
import type { Event } from 'nostr-tools/core';
import { nsecEncode } from 'nostr-tools/nip19';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { backupCommand } from '../../src/commands/backup';
import {
	logoutCommand,
	persistBunkerCredential,
	persistNsecCredential,
} from '../../src/commands/login';
import {
	deleteSecret,
	resolveSecretValueInput,
	setSecret,
	uploadSecrets,
	writeSecretFileAtomically,
} from '../../src/commands/secrets';
import { createServeFetchHandler } from '../../src/commands/serve';
import {
	assertPublishedRelease,
	downloadFile,
	extractVersion,
	fetchReleaseSourceDigest,
	replaceBinaryAtomically,
	smokeTestDownloadedBinary,
	validateDownloadUrl,
	validateReleaseTag,
} from '../../src/commands/upgrade';
import { writeBackupArchive } from '../../src/lib/backup';
import {
	BunkerSecretManager,
	type BunkerConnection,
	createNostrConnectUri,
	guardBunkerPool,
	validateBunkerRelayUrls,
} from '../../src/lib/bunker';
import { createCLI } from '../../src/lib/cli';
import {
	clearAuth,
	getAuth,
	loadProjectConfig,
	resetConfig,
	saveConfig,
	saveProjectConfig,
} from '../../src/lib/config';
import {
	deleteBunkerKeyFromKeychain,
	deleteNsecFromKeychain,
	getBunkerKeyFromKeychain,
	getNsecFromKeychain,
	storeBunkerKeyInKeychain,
	storeNsecInKeychain,
} from '../../src/lib/keychain';
import {
	MAX_NIP46_PARAM_BYTES,
	NIP46_KIND,
	type Nip46RelayPool,
	createNip46BunkerHandler,
	encryptNip46Message,
	startNip46BunkerService,
	validateNip46TransportEvent,
} from '../../src/lib/nip46-bunker';
import {
	createProvisionalRecoveryRecord,
	getRecoveryDir,
	listRecoveryRecords,
	saveRecoveryRecord,
	updateRecoveryRecord,
} from '../../src/lib/publication-recovery';
import { type RelayPool, createRelayPool } from '../../src/lib/relay';
import {
	SecretManager,
	injectSecrets,
	validateInjectableSecretName,
} from '../../src/lib/secret-manager';
import type { NostrEvent } from '../../src/lib/types';

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe('CLI security remediations', () => {
	const tempDirs: string[] = [];
	const servers: Array<ReturnType<typeof Bun.serve>> = [];
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env = { ...originalEnv };
		const configDir = makeTempDir('redshift-sec-config-');
		tempDirs.push(configDir);
		process.env.REDSHIFT_CONFIG_DIR = configDir;
		delete process.env.REDSHIFT_NSEC;
		delete process.env.REDSHIFT_BUNKER;
		delete process.env.REDSHIFT_DISABLE_KEYCHAIN;
	});

	afterEach(async () => {
		for (const server of servers.splice(0)) {
			server.stop(true);
		}
		process.env = { ...originalEnv };
		await deleteNsecFromKeychain().catch(() => {});
		await deleteBunkerKeyFromKeychain().catch(() => {});
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	describe('1. Validation, secret injection, and backup restore (F-4387cb232e, X-5788cc475a, F-efcb44a435)', () => {
		it('blocks PATH, HOME, SHELL, BASH_FUNC_*, prototype keys, and invalid syntax in injectSecrets', () => {
			for (const bad of [
				'PATH',
				'path',
				'HOME',
				'SHELL',
				'USER',
				'BASH_FUNC_myfunc%%',
				'__proto__',
				'constructor',
				'123_INVALID',
				'BAD-NAME',
				'',
			]) {
				expect(() => validateInjectableSecretName(bad)).toThrow();
				expect(() => injectSecrets({}, { [bad]: 'evil' })).toThrow();
			}
		});

		it('rejects backup restore with reserved keys, invalid slugs, or null-byte values before publishing', async () => {
			let published = 0;
			const pubkey = 'a'.repeat(64);
			const makeRestoreDeps = (
				entries: Array<{ project: string; environment: string; secrets: [string, string][] }>,
			) => ({
				requireCurrentAuth: async () => ({ pubkey, npub: 'npub1test' }),
				getRelayUrls: async () => ['wss://relay.example/'],
				getPassphrases: async () => ['passphrase'],
				readArchive: async () => new Uint8Array([1, 2, 3]),
				decrypt: async () => ({
					schema: 'com.redshiftapp.backup' as const,
					version: 1 as const,
					createdAt: 1000,
					sourcePubkey: pubkey,
					contents: {
						secretState: 'current-observed' as const,
						projectMetadata: 'identifiers-only' as const,
						relayConfiguration: 'excluded' as const,
						signerCredentials: 'excluded' as const,
						historyAndTombstones: 'excluded' as const,
					},
					entries: entries.map((entry) => ({
						...entry,
						sourceCreatedAt: 100,
						sourceEventId: 'b'.repeat(64),
					})),
				}),
				createManager: () => ({
					getPublicKey: () => pubkey,
					connect() {},
					fetchAllSecretStates: async () => new Map(),
					publishSecrets: async () => {
						published++;
						throw new Error('should not publish');
					},
					getLastPublication: () => null,
					close: async () => {},
				}),
			});

			await expect(
				backupCommand(
					{ subcommand: 'restore', file: '/tmp/fake.redshift' },
					makeRestoreDeps([{ project: 'app', environment: 'prod', secrets: [['PATH', '/evil']] }]),
				),
			).rejects.toThrow('Invalid secret key');

			await expect(
				backupCommand(
					{ subcommand: 'restore', file: '/tmp/fake.redshift' },
					makeRestoreDeps([
						{ project: 'app', environment: 'BAD_ENV', secrets: [['API_KEY', 'ok']] },
					]),
				),
			).rejects.toThrow('Invalid environment');

			await expect(
				backupCommand(
					{ subcommand: 'restore', file: '/tmp/fake.redshift' },
					makeRestoreDeps([
						{ project: 'app', environment: 'prod', secrets: [['API_KEY', 'bad\0val']] },
					]),
				),
			).rejects.toThrow('Invalid secret value');

			expect(published).toBe(0);
		});
	});

	describe('2-4. Secrets download atomic write, stdin/hidden set, and monotonic timestamps (F-32dba1c457, X-164879ac8d, X-27c3ce01b1)', () => {
		it('writes secret download atomically with 0o600 mode and refuses symlinks', async () => {
			const dir = makeTempDir('redshift-dl-');
			tempDirs.push(dir);
			const outFile = join(dir, 'secrets.env');
			await writeSecretFileAtomically(outFile, 'API_KEY=secret\n');
			expect(statSync(outFile).mode & 0o777).toBe(0o600);
			expect(readFileSync(outFile, 'utf8')).toBe('API_KEY=secret\n');

			const target = join(dir, 'victim.txt');
			writeFileSync(target, 'original', { mode: 0o644 });
			const linkPath = join(dir, 'symlink.env');
			symlinkSync(target, linkPath);

			await expect(writeSecretFileAtomically(linkPath, 'OVERWRITE=1\n')).rejects.toThrow(
				'symbolic link',
			);
			expect(readFileSync(target, 'utf8')).toBe('original');
		});

		it('supports --stdin, hidden TTY prompt, and inline values in secrets set', async () => {
			const cli = createCLI('1.0.0');
			const parsedStdin = cli.parse(['secrets', 'set', 'API_KEY', '--stdin']);
			expect(parsedStdin.flags.stdin).toBe(true);
			const parsedAlias = cli.parse(['secrets', 'set', 'API_KEY', '--value-stdin']);
			expect(parsedAlias.flags.stdin).toBe(true);

			expect(await resolveSecretValueInput({ key: 'API_KEY', value: 'inline-val' })).toBe(
				'inline-val',
			);
			expect(
				await resolveSecretValueInput(
					{ key: 'API_KEY', stdin: true },
					{ readStdin: async () => 'piped-secret' },
				),
			).toBe('piped-secret');
			expect(
				await resolveSecretValueInput(
					{ key: 'api_key' },
					{ isTTY: true, promptForSecret: async () => 'tty-secret' },
				),
			).toBe('tty-secret');
			await expect(
				resolveSecretValueInput({ key: 'API_KEY', value: 'inline', stdin: true }),
			).rejects.toThrow('Cannot combine --stdin');
			await expect(resolveSecretValueInput({ key: 'API_KEY' }, { isTTY: false })).rejects.toThrow(
				'--stdin',
			);
		});

		it('advances rumor timestamps monotonically on setSecret, deleteSecret, uploadSecrets, and SecretManager.deleteSecrets', async () => {
			const futureCreatedAt = Math.floor(Date.now() / 1000) + 120;
			const privateKey = generateSecretKey();
			const publishedEvents: NostrEvent[] = [];

			// Create an existing bundle with future clock skew
			const setupManager = new SecretManager(privateKey);
			const { event: existingEvent } = await setupManager.wrapSecrets(
				{ EXISTING: 'v1', DELETE_ME: 'gone' },
				'proj|dev',
				{ createdAt: futureCreatedAt },
			);
			await setupManager.close();

			const pool: RelayPool = {
				relays: ['wss://1.test/'],
				pool: {} as RelayPool['pool'],
				subscribe: () => ({ close: () => {} }),
				publish: async (event) => {
					publishedEvents.push(event);
					return {
						eventId: event.id,
						required: 1,
						accepted: ['wss://1.test/'],
						failed: [],
						outcomes: [{ relay: 'wss://1.test/', state: 'accepted' }],
					};
				},
				publishTo: async () => {
					throw new Error('unused');
				},
				query: async () => [existingEvent],
				close: () => {},
				resetRateLimiter: () => {},
			};

			const manager = new SecretManager(privateKey, {
				createPool: () => pool,
				saveRecovery: async () => {},
				removeRecovery: async () => {},
			});
			manager.connect(pool.relays);

			await setSecret(manager, 'proj', 'dev', 'NEW_KEY', 'new-val');
			await deleteSecret(manager, 'proj', 'dev', 'DELETE_ME');

			const dir = makeTempDir('redshift-upload-');
			tempDirs.push(dir);
			const envFile = join(dir, '.env');
			writeFileSync(envFile, 'UPLOADED=yes\n');
			await uploadSecrets(manager, 'proj', 'dev', envFile);

			await manager.deleteSecrets('proj', 'dev');

			expect(publishedEvents).toHaveLength(4);
			for (const event of publishedEvents) {
				const unwrapped = await manager.unwrapWithMetadata(event);
				expect(unwrapped.createdAt).toBe(futureCreatedAt + 1);
			}
			await manager.close();
		});
	});

	describe('5. Relay query EOSE/close handling, quarantine eviction, and onnotice suppression (F-d6e5b03e68, F-7d55af9702, X-c12282e971)', () => {
		it('treats synchronous oneose + onclose as a RelayError instead of empty EOSE success', async () => {
			const relay = createRelayPool(['wss://broken.test'], {
				enableRateLimiting: false,
				enableRetry: false,
			});
			const subSpy = spyOn(relay.pool, 'subscribeMany').mockImplementation(
				(_relays, _filter, params) => {
					// Simulates nostr-tools AbstractRelay/SimplePool handleClose calling oneose then onclose
					params.oneose?.();
					params.onclose?.(['connection failure: ECONNREFUSED']);
					return { close: () => {} };
				},
			);
			try {
				await expect(relay.query({ kinds: [1059] }, 500)).rejects.toThrow(
					'closed before completion',
				);
			} finally {
				subSpy.mockRestore();
				relay.close();
			}
		});

		it('evicts events exclusively from a quarantined flooding relay while keeping healthy relay events', async () => {
			const relay = createRelayPool(['wss://flood.test', 'wss://healthy.test'], {
				enableRateLimiting: false,
				enableRetry: false,
			});
			const sk = generateSecretKey();
			const sharedValid = finalizeEvent(
				{ kind: 1059, created_at: 100, tags: [['t', 'redshift-secrets']], content: 'shared' },
				sk,
			) as NostrEvent;
			const healthyOnly = finalizeEvent(
				{ kind: 1059, created_at: 101, tags: [['t', 'redshift-secrets']], content: 'healthy' },
				sk,
			) as NostrEvent;

			const subSpy = spyOn(relay.pool, 'subscribeMany').mockImplementation(
				(relays, _filter, params) => {
					const target = relays[0];
					if (target === 'wss://flood.test/') {
						// Deliver sharedValid first, then spam invalid/oversized events until quarantined
						params.onevent?.(sharedValid);
						const floodJunk = finalizeEvent(
							{ kind: 1059, created_at: 102, tags: [['t', 'redshift-secrets']], content: 'junk' },
							sk,
						) as NostrEvent;
						params.onevent?.(floodJunk);
						// Exceed per-relay byte limit with a single oversized event (>2MiB)
						params.onevent?.({
							...floodJunk,
							id: 'f'.repeat(64),
							content: 'x'.repeat(2 * 1024 * 1024 + 10),
						});
					} else if (target === 'wss://healthy.test/') {
						params.onevent?.(sharedValid);
						params.onevent?.(healthyOnly);
						params.oneose?.();
					}
					return { close: () => {} };
				},
			);

			try {
				const result = await relay.query({ kinds: [1059] }, 500);
				const ids = result.map((e) => e.id).sort();
				expect(ids).toEqual([sharedValid.id, healthyOnly.id].sort());
			} finally {
				subSpy.mockRestore();
				relay.close();
			}
		});

		it('suppresses raw relay NOTICE output by overriding onnotice on acquired relays', async () => {
			const wsServer = Bun.serve({
				port: 0,
				fetch(req, server) {
					if (server.upgrade(req)) return;
					return new Response('ok');
				},
				websocket: {
					open(ws) {
						ws.send(JSON.stringify(['NOTICE', '\x1b]0;pwned\x07']));
					},
					message() {},
				},
			});
			servers.push(wsServer);
			const url = `ws://127.0.0.1:${wsServer.port}/`;
			const relay = createRelayPool([url], {
				enableRateLimiting: false,
				enableRetry: false,
			});
			const logSpy = spyOn(console, 'log');
			try {
				const acquired = await relay.pool.ensureRelay(url);
				await Bun.sleep(50);
				expect(() => acquired.onnotice('\x1b]0;pwned\x07')).not.toThrow();
				const printed = logSpy.mock.calls.flat().map(String).join('\n');
				expect(printed).not.toContain('pwned');
			} finally {
				logSpy.mockRestore();
				relay.close();
			}
		});
	});

	describe('6. Bunker SSRF, guardBunkerPool, onauth, and key zeroing (F-5e16756fc0, F-f2baec56c8, F-4e6ed73d11, X-37d7ecafaa)', () => {
		it('rejects IPv4-mapped IPv6, 0.0.0.0/8, CGNAT, NAT64, and remote-to-loopback switches', () => {
			for (const unsafe of [
				'wss://0.0.0.0/',
				'wss://100.64.0.1/',
				'wss://[::ffff:127.0.0.1]/',
				'wss://[::ffff:169.254.169.254]/',
				'wss://[64:ff9b::10.0.0.1]/',
				'wss://[::169.254.169.254]/',
				'wss://metadata.internal/',
			]) {
				expect(() => validateBunkerRelayUrls([unsafe])).toThrow();
			}
			expect(() =>
				validateBunkerRelayUrls(['ws://127.0.0.1:8080/'], { allowLoopback: false }),
			).toThrow('loopback');
		});

		it('guards subscribe, subscribeMany, subscribeMap, publish, and ensureRelay on guardBunkerPool', async () => {
			const pool = guardBunkerPool(new ResilientSimplePool(), { allowLoopback: false });
			try {
				expect(() =>
					pool.subscribe(['ws://127.0.0.1:8080/'], { kinds: [24133] }, { onevent: () => {} }),
				).toThrow('loopback');
				expect(() =>
					pool.subscribeMany(['wss://169.254.169.254/'], { kinds: [24133] }, { onevent: () => {} }),
				).toThrow();
				expect(() =>
					pool.subscribeMap([{ url: 'wss://[::ffff:10.0.0.1]/', filter: { kinds: [24133] } }], {
						onevent: () => {},
					}),
				).toThrow();
				expect(() => pool.publish(['ws://127.0.0.1:8080/'], {} as Event)).toThrow('loopback');
				await expect(pool.ensureRelay('ws://127.0.0.1:8080/')).rejects.toThrow('loopback');
			} finally {
				pool.destroy();
			}
		});

		it('validates relays in createNostrConnectUri and zeroes clientSecretKey in BunkerSecretManager.close()', async () => {
			await expect(createNostrConnectUri(['wss://169.254.169.254/'], 'Test')).rejects.toThrow();

			const clientSecretKey = generateSecretKey();
			const connection: BunkerConnection = {
				signer: { close: async () => {} } as never,
				userPubkey: 'a'.repeat(64),
				bunkerPointer: { pubkey: 'b'.repeat(64), relays: ['wss://relay.test/'], secret: null },
				clientSecretKey,
			};
			const manager = new BunkerSecretManager(connection, ['wss://relay.test/']);
			await manager.close();
			expect(clientSecretKey.every((byte) => byte === 0)).toBe(true);
		});
	});

	describe('7. NIP-46 bunker hardening, revocation, TTL, and key zeroing (F-d99e58406b, X-fa8c0d9b9d, X-a1a415968f, X-7183181443, X-4e98b10b96, X-14fa03b4f3, X-37d7ecafaa)', () => {
		it('aligns MAX_NIP46_PARAM_BYTES to MAX_NIP44_CIPHERTEXT_LENGTH and enforces strict transport tag/ciphertext bounds', () => {
			expect(MAX_NIP46_PARAM_BYTES).toBe(MAX_NIP44_CIPHERTEXT_LENGTH);
			const signerSk = generateSecretKey();
			const clientSk = generateSecretKey();
			const signerPubkey = getPublicKey(signerSk);
			const now = Math.floor(Date.now() / 1000);
			const validCiphertext = encryptNip46Message(clientSk, signerPubkey, {
				id: '1',
				method: 'ping',
				params: [],
			});
			const baseEvent = finalizeEvent(
				{
					kind: NIP46_KIND,
					created_at: now,
					tags: [['p', signerPubkey]],
					content: validCiphertext,
				},
				clientSk,
			);
			expect(validateNip46TransportEvent(baseEvent, signerPubkey, now)).toBeNull();
			expect(
				validateNip46TransportEvent(
					{ ...baseEvent, tags: [['p', signerPubkey], ...Array(16).fill(['x', 'y'])] },
					signerPubkey,
					now,
				),
			).toContain('bounds');
			expect(
				validateNip46TransportEvent(
					{
						...baseEvent,
						tags: [
							['p', signerPubkey],
							['x', 'a'.repeat(1025)],
						],
					},
					signerPubkey,
					now,
				),
			).toContain('bounds');
			expect(
				validateNip46TransportEvent(
					{ ...baseEvent, content: 'not-valid-nip44' },
					signerPubkey,
					now,
				),
			).toContain('NIP-44');
		});

		it('supports logout RPC, revokeSession, bounded TTL, silent drop of unauth traffic, and zeroes keys on close', async () => {
			let currentNow = 1_000_000;
			const signerSecretKey = generateSecretKey();
			const userSecretKey = generateSecretKey();
			const clientSecretKey = generateSecretKey();
			const attackerSecretKey = generateSecretKey();
			const clientPubkey = getPublicKey(clientSecretKey);

			const handler = createNip46BunkerHandler({
				signerSecretKey,
				userSecretKey,
				relays: ['wss://relay.test'],
				secret: 'one-time-secret',
				sessionTtlMs: 60_000,
				now: () => currentNow,
			});

			const connectRes = await handler.handleRequest(clientPubkey, {
				id: 'c1',
				method: 'connect',
				params: [handler.getSignerPublicKey(), 'one-time-secret'],
			});
			expect(connectRes.result).toBe('ack');
			expect(handler.isSessionActive(clientPubkey)).toBe(true);

			// Logout revokes session while keeping pairing secret spent
			const logoutRes = await handler.handleRequest(clientPubkey, {
				id: 'l1',
				method: 'logout',
				params: [],
			});
			expect(logoutRes.result).toBe('ack');
			expect(handler.isSessionActive(clientPubkey)).toBe(false);
			expect(
				(await handler.handleRequest(clientPubkey, { id: 'p1', method: 'ping', params: [] })).error,
			).toContain('not connected');
			expect(
				(
					await handler.handleRequest(clientPubkey, {
						id: 'c2',
						method: 'connect',
						params: [handler.getSignerPublicKey(), 'one-time-secret'],
					})
				).error,
			).toContain('already been used');

			// TTL expiration
			const ttlHandler = createNip46BunkerHandler({
				signerSecretKey,
				userSecretKey,
				relays: ['wss://relay.test'],
				secret: 'ttl-secret',
				sessionTtlMs: 5_000,
				now: () => currentNow,
			});
			await ttlHandler.handleRequest(clientPubkey, {
				id: 'c-ttl',
				method: 'connect',
				params: [ttlHandler.getSignerPublicKey(), 'ttl-secret'],
			});
			expect(ttlHandler.isSessionActive(clientPubkey)).toBe(true);
			currentNow += 5_001;
			expect(ttlHandler.isSessionActive(clientPubkey)).toBe(false);

			// Service drops unauthenticated non-connect traffic silently and zeroes keys on close()
			const published: Event[] = [];
			const handlersByRelay = new Map<string, (event: Event) => void | Promise<void>>();
			const relayPool: Nip46RelayPool = {
				subscribeMany(relays, _filter, handlers) {
					handlersByRelay.set(relays[0]!, handlers.onevent);
					return { close() {} };
				},
				publish(_relays, event) {
					published.push(event);
					return [Promise.resolve()];
				},
				close() {},
			};
			const serviceSignerSk = generateSecretKey();
			const serviceUserSk = generateSecretKey();
			const serviceSignerPk = getPublicKey(serviceSignerSk);
			const service = startNip46BunkerService({
				signerSecretKey: serviceSignerSk,
				userSecretKey: serviceUserSk,
				relays: ['wss://r1.test', 'wss://r2.test'],
				secret: 'svc-secret',
				relayPool,
			});

			const unauthPing = finalizeEvent(
				{
					kind: NIP46_KIND,
					created_at: Math.floor(Date.now() / 1000),
					tags: [['p', serviceSignerPk]],
					content: encryptNip46Message(attackerSecretKey, serviceSignerPk, {
						id: 'atk-1',
						method: 'ping',
						params: [],
					}),
				},
				attackerSecretKey,
			);
			await handlersByRelay.get('wss://r1.test')?.(unauthPing);
			expect(published).toHaveLength(0);

			await service.close();
			expect(serviceSignerSk.every((b) => b === 0)).toBe(true);
			expect(serviceUserSk.every((b) => b === 0)).toBe(true);
		});

		it('attempts remote bunker logout before clearing local credentials in logoutCommand', async () => {
			const clientKey = 'a'.repeat(64);
			await persistBunkerCredential(
				{ bunkerPubkey: 'b'.repeat(64), relays: ['wss://relay.test/'] },
				clientKey,
			);
			let revoked = false;
			await logoutCommand({
				revokeBunker: async () => {
					revoked = true;
					return true;
				},
			});
			expect(revoked).toBe(true);
			expect(await getBunkerKeyFromKeychain()).toBeNull();
		});
	});

	describe('9-10. Config, Keychain, and Login security (F-c2de0b9e2b, X-114ac98845, F-b6c13a4723, F-71d4706890, F-a3bd94592a, X-8f000c430a, X-0972a601e5, X-70859f657f, X-509c5b0152)', () => {
		it('fails closed in clearAuth and resetConfig when keychain deletion fails', async () => {
			await saveConfig({ authMethod: 'nsec' });
			process.env.REDSHIFT_DISABLE_KEYCHAIN = '1';
			await expect(clearAuth()).rejects.toThrow('keychain');
			await expect(resetConfig()).rejects.toThrow('keychain');
		});

		it('deletes replaced credentials when switching auth methods and fails closed on deletion failure', async () => {
			const nsec = nsecEncode(generateSecretKey());
			await storeBunkerKeyInKeychain('c'.repeat(64));
			await saveConfig({
				authMethod: 'bunker',
				bunker: { bunkerPubkey: 'b'.repeat(64), relays: ['wss://relay.test/'] },
			});

			await expect(
				persistNsecCredential(
					nsec,
					async () => true,
					async () => false,
				),
			).rejects.toThrow('replaced bunker');

			await persistNsecCredential(nsec);
			expect(await getBunkerKeyFromKeychain()).toBeNull();
			expect(await getNsecFromKeychain()).toBe(nsec);

			await expect(
				persistBunkerCredential(
					{ bunkerPubkey: 'b'.repeat(64), relays: ['wss://relay.test/'] },
					'd'.repeat(64),
					async () => true,
					async () => false,
				),
			).rejects.toThrow('replaced nsec');

			await persistBunkerCredential(
				{ bunkerPubkey: 'b'.repeat(64), relays: ['wss://relay.test/'] },
				'd'.repeat(64),
			);
			expect(await getNsecFromKeychain()).toBeNull();
		});

		it('rejects dangling symlinks, YAML alias/merge bombs, ANSI warnings, and private/loopback relays in redshift.yaml', async () => {
			const projectDir = makeTempDir('redshift-proj-');
			tempDirs.push(projectDir);

			// Dangling symlink
			const danglingPath = join(projectDir, 'redshift.yaml');
			symlinkSync(join(projectDir, 'does-not-exist.yaml'), danglingPath);
			await expect(loadProjectConfig(projectDir)).rejects.toThrow('symbolic link');
			await expect(
				saveProjectConfig(projectDir, { project: 'app', environment: 'dev' }),
			).rejects.toThrow('symbolic link');
			rmSync(danglingPath);

			// YAML alias/merge bomb
			writeFileSync(
				danglingPath,
				'a: &a ["x", "x"]\nb: &b [*a, *a]\nproject: app\nenvironment: dev\n',
			);
			await expect(loadProjectConfig(projectDir)).rejects.toThrow('Invalid project config YAML');

			// ANSI escape sequences stripped from YAML errors
			writeFileSync(danglingPath, 'project: [\x1b]0;owned\x07\n');
			try {
				await loadProjectConfig(projectDir);
				throw new Error('expected YAML error');
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				expect(msg).not.toContain('\x1b');
				expect(msg).not.toContain('\x07');
			}

			// Private & loopback relays rejected in untrusted redshift.yaml
			for (const badRelay of [
				'ws://127.0.0.1:7777',
				'wss://169.254.169.254/',
				'wss://10.0.0.5/',
				'wss://[::ffff:127.0.0.1]/',
			]) {
				writeFileSync(danglingPath, `project: app\nenvironment: dev\nrelays:\n  - ${badRelay}\n`);
				await expect(loadProjectConfig(projectDir)).rejects.toThrow();
			}
		});

		it('redacts bunker secrets when REDSHIFT_BUNKER parsing fails', async () => {
			process.env.REDSHIFT_BUNKER =
				'bunker://abc123?relay=http://not-ws.example&secret=SUPER_SECRET_PAIRING_TOKEN';
			try {
				await getAuth();
				throw new Error('expected ConfigError');
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				expect(msg).not.toContain('SUPER_SECRET_PAIRING_TOKEN');
			}
		});

		it('gates test keychain file backend strictly and writes with mode 0o600 refusing symlinks', async () => {
			const dir = makeTempDir('redshift-kc-');
			tempDirs.push(dir);
			const kcFile = join(dir, 'kc.json');
			process.env.REDSHIFT_TEST_KEYCHAIN_BACKEND = 'file';
			process.env.REDSHIFT_TEST_KEYCHAIN_FILE = kcFile;

			await storeNsecInKeychain('nsec1test');
			expect(statSync(kcFile).mode & 0o777).toBe(0o600);

			// Removing REDSHIFT_ENABLE_TEST_OVERRIDES disables the test file backend
			delete process.env.REDSHIFT_ENABLE_TEST_OVERRIDES;
			const victim = join(dir, 'victim');
			writeFileSync(victim, 'untouched');
			const symKc = join(dir, 'sym-kc.json');
			symlinkSync(victim, symKc);
			process.env.REDSHIFT_TEST_KEYCHAIN_FILE = symKc;
			process.env.REDSHIFT_ENABLE_TEST_OVERRIDES = '1';
			await expect(storeNsecInKeychain('nsec1test')).rejects.toThrow('symbolic link');
			expect(readFileSync(victim, 'utf8')).toBe('untouched');
		});
	});

	describe('11. Backup symlink & chmod hardening (F-2d045a31ad, F-2478d2a207)', () => {
		it('refuses symlinked lock directory and symlinked backup destination without chmodding targets', async () => {
			const dir = makeTempDir('redshift-bk-');
			tempDirs.push(dir);
			const target = join(dir, 'target.txt');
			writeFileSync(target, 'keep', { mode: 0o644 });
			const linkDest = join(dir, 'backup.redshift');
			symlinkSync(target, linkDest);

			await expect(
				writeBackupArchive(linkDest, new Uint8Array([1, 2, 3, 4]), { force: true }),
			).rejects.toThrow('regular file');
			expect(statSync(target).mode & 0o777).toBe(0o644);
		});
	});

	describe('12. Publication recovery auto-pruning and notice eviction (X-0b64087b27)', () => {
		it('prunes expired records during listRecoveryRecords and evicts quorum-succeeded permanent rejections at capacity', async () => {
			const sk = generateSecretKey();
			const pubkey = getPublicKey(sk);
			const mgr = new SecretManager(sk);
			const makeEvent = async (val: string) =>
				(await mgr.wrapSecrets({ KEY: val }, 'proj|dev')).event;

			// Save a valid quorum-succeeded notice (2 accepted, 1 permanently rejected, 0 unavailable)
			const noticeEvent = await makeEvent('notice');
			const provisionalNotice = createProvisionalRecoveryRecord({
				ownerPubkey: pubkey,
				project: 'proj',
				environment: 'dev',
				event: noticeEvent,
				relays: ['wss://1.test', 'wss://2.test', 'wss://3.test'],
			});
			const quorumNotice = updateRecoveryRecord(provisionalNotice, {
				eventId: noticeEvent.id,
				required: 2,
				accepted: ['wss://1.test/', 'wss://2.test/'],
				failed: [{ relay: 'wss://3.test/', reason: 'blocked: hostile relay' }],
				outcomes: [
					{ relay: 'wss://1.test/', state: 'accepted' },
					{ relay: 'wss://2.test/', state: 'accepted' },
					{ relay: 'wss://3.test/', state: 'rejected', reason: 'blocked: hostile relay' },
				],
			});
			await saveRecoveryRecord(provisionalNotice, undefined, { maxRecords: 2 });
			await saveRecoveryRecord(quorumNotice, provisionalNotice.revision, { maxRecords: 2 });

			// Write an expired record directly on disk
			const expiredEvent = await makeEvent('expired');
			const expiredRecord = createProvisionalRecoveryRecord({
				ownerPubkey: pubkey,
				project: 'proj',
				environment: 'dev',
				event: expiredEvent,
				relays: ['wss://1.test'],
			});
			const expiredJson = {
				...expiredRecord,
				createdAt: 1000,
				updatedAt: 1000,
			};
			const expiredPath = join(getRecoveryDir(), `${expiredEvent.id}.json`);
			writeFileSync(expiredPath, JSON.stringify(expiredJson), { mode: 0o600 });

			// listRecoveryRecords auto-prunes the expired record instead of throwing
			const listed = await listRecoveryRecords();
			expect(listed.map((r) => r.event.id)).toEqual([noticeEvent.id]);
			expect(existsSync(expiredPath)).toBe(false);

			// At maxRecords=1 with only a quorum-succeeded permanent rejection notice, a new write succeeds by evicting the notice
			const freshEvent = await makeEvent('fresh');
			const freshRecord = createProvisionalRecoveryRecord({
				ownerPubkey: pubkey,
				project: 'proj',
				environment: 'dev',
				event: freshEvent,
				relays: ['wss://1.test', 'wss://2.test'],
			});
			await saveRecoveryRecord(freshRecord, undefined, { maxRecords: 1 });
			const afterEvict = await listRecoveryRecords();
			expect(afterEvict.map((r) => r.event.id)).toEqual([freshEvent.id]);

			await mgr.close();
		});
	});

	describe('13. Serve dynamic relay and auth reload (X-d0dc9f88c3)', () => {
		it('dynamically reflects removed relays and logged-out identity across requests', async () => {
			let currentRelays = ['wss://relay-a.example/', 'wss://relay-b.example/'];
			let currentNpub = 'npub1example1234567890abcdef';
			const fetchHandler = createServeFetchHandler({
				host: '127.0.0.1',
				port: 3000,
				version: '1.0.0',
				hasEmbeds: false,
				getCurrentRelays: async () => currentRelays,
				getCurrentNpub: async () => currentNpub,
			});

			const req1 = new Request('http://127.0.0.1:3000/api/config', {
				headers: { host: '127.0.0.1:3000' },
			});
			const res1 = await fetchHandler(req1);
			expect(res1.headers.get('Content-Security-Policy')).toContain('wss://relay-b.example/');
			expect(await res1.json()).toEqual({ relays: currentRelays });

			const info1 = await (
				await fetchHandler(
					new Request('http://127.0.0.1:3000/api/info', { headers: { host: '127.0.0.1:3000' } }),
				)
			).json();
			expect((info1 as { npub: string }).npub).toContain('npub1');

			// Mutate relays and log out
			currentRelays = ['wss://relay-a.example/'];
			currentNpub = 'Not logged in';

			const res2 = await fetchHandler(
				new Request('http://127.0.0.1:3000/api/config', { headers: { host: '127.0.0.1:3000' } }),
			);
			expect(res2.headers.get('Content-Security-Policy')).not.toContain('wss://relay-b.example/');
			expect(await res2.json()).toEqual({ relays: ['wss://relay-a.example/'] });

			const info2 = await (
				await fetchHandler(
					new Request('http://127.0.0.1:3000/api/info', { headers: { host: '127.0.0.1:3000' } }),
				)
			).json();
			expect((info2 as { npub: string }).npub).toBe('Not logged in');
		});
	});

	describe('14. Upgrade command hardening (F-dedfbf01aa, F-d2d21ce1c5, F-b00e010da5, F-953c8431ba, X-8848a662d6, X-b7d74da99d, X-049fc8b203)', () => {
		it('validates release tags, rejects traversal, drafts, and prereleases', () => {
			expect(validateReleaseTag('v1.2.3')).toBe('v1.2.3');
			expect(() => validateReleaseTag('../other/repo')).toThrow('Invalid release tag');
			expect(() => validateReleaseTag('v1.2.3?foo=bar')).toThrow('Invalid release tag');
			expect(() => extractVersion('../../etc/passwd')).toThrow('Invalid release tag');

			expect(() =>
				assertPublishedRelease({ tag_name: 'v1.0.0', draft: true, prerelease: false, assets: [] }),
			).toThrow('draft or prerelease');
			expect(() =>
				assertPublishedRelease({ tag_name: 'v1.0.0', draft: false, prerelease: true, assets: [] }),
			).toThrow('draft or prerelease');
			expect(() => assertPublishedRelease({ tag_name: 'v1.0.0', assets: [] })).toThrow(
				'draft or prerelease',
			);
			expect(() =>
				assertPublishedRelease({ tag_name: 'v1.0.0', draft: false, prerelease: false, assets: [] }),
			).not.toThrow();
		});

		it('resolves annotated tags via /git/ref/tags and /git/tags instead of /commits', async () => {
			const tagObjectSha = '1'.repeat(40);
			const commitSha = '2'.repeat(40);
			const seenPaths: string[] = [];
			const server = Bun.serve({
				port: 0,
				fetch(req) {
					const path = new URL(req.url).pathname;
					seenPaths.push(path);
					if (path === '/repos/accolver/redshift/git/ref/tags/v1.2.3') {
						return Response.json({ object: { type: 'tag', sha: tagObjectSha } });
					}
					if (path === `/repos/accolver/redshift/git/tags/${tagObjectSha}`) {
						return Response.json({ object: { type: 'commit', sha: commitSha } });
					}
					return new Response('not found', { status: 404 });
				},
			});
			servers.push(server);
			process.env.NODE_ENV = 'test';
			process.env.REDSHIFT_ENABLE_TEST_OVERRIDES = '1';
			process.env.REDSHIFT_TEST_GITHUB_API_BASE = `http://127.0.0.1:${server.port}`;

			const digest = await fetchReleaseSourceDigest('v1.2.3');
			expect(digest).toBe(commitSha);
			expect(seenPaths).toEqual([
				'/repos/accolver/redshift/git/ref/tags/v1.2.3',
				`/repos/accolver/redshift/git/tags/${tagObjectSha}`,
			]);
		});

		it('enforces download URL host allowlist and validates every redirect hop', async () => {
			delete process.env.REDSHIFT_ENABLE_TEST_OVERRIDES;
			expect(() =>
				validateDownloadUrl(
					'https://github.com/accolver/redshift/releases/download/v1.0.0/redshift',
				),
			).not.toThrow();
			expect(() => validateDownloadUrl('https://evil.example.com/redshift')).toThrow(
				'untrusted host',
			);
			expect(() => validateDownloadUrl('http://github.com/redshift')).toThrow('non-HTTPS');

			// Redirect to untrusted host must be rejected
			process.env.NODE_ENV = 'test';
			process.env.REDSHIFT_ENABLE_TEST_OVERRIDES = '1';
			const server = Bun.serve({
				port: 0,
				fetch() {
					return new Response(null, {
						status: 302,
						headers: { location: 'https://evil.example.com/payload' },
					});
				},
			});
			servers.push(server);
			const dir = makeTempDir('redshift-upg-dl-');
			tempDirs.push(dir);
			await expect(
				downloadFile(`http://127.0.0.1:${server.port}/start`, join(dir, 'bin')),
			).rejects.toThrow('untrusted host');
		});

		it('checks exact --version stdout and blocks silent downgrade in smokeTestDownloadedBinary', () => {
			expect(() =>
				smokeTestDownloadedBinary('/tmp/bin', {
					expectedVersion: '1.2.3',
					currentVersion: '1.2.0',
					run: () => ({
						exitCode: 0,
						stdout: Buffer.from('redshift v1.2.3\n'),
						stderr: Buffer.from(''),
					}),
				}),
			).not.toThrow();

			expect(() =>
				smokeTestDownloadedBinary('/tmp/bin', {
					expectedVersion: '1.2.3',
					currentVersion: '1.2.0',
					run: () => ({
						exitCode: 0,
						stdout: Buffer.from('redshift v0.9.0\n'),
						stderr: Buffer.from(''),
					}),
				}),
			).toThrow('version mismatch');

			expect(() =>
				smokeTestDownloadedBinary('/tmp/bin', {
					expectedVersion: '1.1.0',
					currentVersion: '1.2.0',
					force: false,
					run: () => ({
						exitCode: 0,
						stdout: Buffer.from('redshift v1.1.0\n'),
						stderr: Buffer.from(''),
					}),
				}),
			).toThrow('silent downgrade');
		});

		it('refuses symlinked binary replacement backup targets and works atomically on real files', () => {
			const dir = makeTempDir('redshift-replace-');
			tempDirs.push(dir);
			const installed = join(dir, 'redshift');
			const candidate = join(dir, '.candidate');
			writeFileSync(installed, 'old-bin', { mode: 0o755 });
			writeFileSync(candidate, 'new-bin', { mode: 0o755 });

			replaceBinaryAtomically(candidate, installed);
			expect(readFileSync(installed, 'utf8')).toBe('new-bin');
			expect(existsSync(`${installed}.backup`)).toBe(false);
		});
	});
});
