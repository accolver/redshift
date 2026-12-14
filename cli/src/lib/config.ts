/**
 * Configuration management for Redshift CLI
 *
 * L2: Function-Author - Config storage and retrieval
 * L4: Integration-Contractor - File system contracts
 */

import { randomBytes } from 'node:crypto';
import {
	constants,
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_RELAYS, isPrivateOrLinkLocalIpLiteral } from '@redshift/crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { validateNsec } from './crypto';
import { ConfigError } from './errors';
import {
	deleteBunkerKeyFromKeychain,
	deleteNsecFromKeychain,
	getBunkerKeyFromKeychain,
	getNsecFromKeychain,
	storeBunkerKeyInKeychain,
	storeNsecInKeychain,
} from './keychain';
import type { AuthMethod, BunkerAuth, RedshiftConfig } from './types';
import { validateEnvironment, validateProjectId, validateRelayUrl } from './validation';

/**
 * Global Redshift configuration stored in ~/.redshift/config.json
 */
export interface Config {
	/** Authentication method */
	authMethod?: AuthMethod;
	/** Legacy plaintext nsec accepted only for one-time keychain migration */
	nsec?: string;
	/** Bunker auth info for NIP-46 */
	bunker?: BunkerAuth;
	/** Default relay URLs */
	relays?: string[];
	/** Default project ID */
	defaultProject?: string;
	/** Default environment slug */
	defaultEnvironment?: string;
}

export interface RelayConfigStatus {
	/** Relay URLs in effect for CLI operations */
	relays: string[];
	/** Whether relays came from user config or built-in defaults */
	source: 'custom' | 'default';
}

/**
 * Result of getPrivateKey indicating where the key came from
 */
export interface PrivateKeyResult {
	nsec: string;
	source: 'env' | 'config' | 'keychain';
}

/**
 * Result of getAuth with any auth method
 */
export interface AuthResult {
	method: AuthMethod;
	/** Present for nsec auth */
	nsec?: string;
	/** Present for bunker auth */
	bunker?: BunkerAuth;
	source: 'env' | 'config' | 'keychain';
}

const CONFIG_FILE = 'config.json';
const PROJECT_CONFIG_FILE = 'redshift.yaml';
const MAX_PROJECT_CONFIG_BYTES = 64 * 1024;
const MAX_RELAY_URLS = 16;
const REDACTED = '[REDACTED]';
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const ANSI_AND_CONTROL_PATTERN =
	/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\u0000-\u001f\u007f-\u009f]/g;

function stripControlChars(value: string): string {
	return value.replace(ANSI_AND_CONTROL_PATTERN, '');
}

function redactBunkerErrorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return stripControlChars(raw)
		.replace(/(bunker:\/\/[^?\s"']+)\?[^\s"']+/gi, '$1?[REDACTED]')
		.replace(/([?&]secret=)[^&\s"']+/gi, '$1[REDACTED]');
}

function isEnoent(error: unknown): boolean {
	return Boolean(
		error &&
			typeof error === 'object' &&
			'code' in error &&
			(error as { code?: unknown }).code === 'ENOENT',
	);
}

export interface NormalizeRelayUrlsOptions {
	allowPrivateOrLoopback?: boolean;
}

export function normalizeRelayUrls(
	relays: string[],
	source = 'relay configuration',
	options: NormalizeRelayUrlsOptions = {},
): string[] {
	const { allowPrivateOrLoopback = true } = options;
	if (relays.length === 0) {
		throw new ConfigError(`${source} must contain at least one relay URL`);
	}
	if (relays.length > MAX_RELAY_URLS) {
		throw new ConfigError(`${source} cannot contain more than ${MAX_RELAY_URLS} relay URLs`);
	}

	const normalized = new Set<string>();
	for (const relay of relays) {
		if (typeof relay !== 'string') {
			throw new ConfigError(`Invalid ${source} URL: expected a string`);
		}
		if (CONTROL_CHAR_PATTERN.test(relay)) {
			throw new ConfigError(`Invalid ${source} URL: control characters are not allowed`);
		}
		const trimmed = relay.trim();
		const validation = validateRelayUrl(trimmed);
		if (!validation.valid) {
			throw new ConfigError(
				`Invalid ${source} URL "${stripControlChars(relay)}": ${validation.error}`,
			);
		}
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) {
			throw new ConfigError(
				`Invalid ${source} URL "${stripControlChars(relay)}": credentials are not allowed`,
			);
		}
		if (!allowPrivateOrLoopback) {
			if (parsed.protocol !== 'wss:') {
				throw new ConfigError(
					`Invalid ${source} URL "${stripControlChars(relay)}": untrusted project relays must use wss://`,
				);
			}
			if (isPrivateOrLinkLocalIpLiteral(parsed.hostname)) {
				throw new ConfigError(
					`Invalid ${source} URL "${stripControlChars(relay)}": private, link-local, and loopback relay targets are not allowed in project config`,
				);
			}
		}
		normalized.add(parsed.href);
	}
	return [...normalized];
}

function validateGlobalConfig(config: Config): Config {
	return {
		...config,
		...(config.relays ? { relays: normalizeRelayUrls(config.relays, 'global relay') } : {}),
		...(config.bunker
			? {
					bunker: {
						...config.bunker,
						relays: normalizeRelayUrls(config.bunker.relays, 'bunker relay'),
					},
				}
			: {}),
	};
}

export function redactConfig(config: Config): Record<string, unknown> {
	return {
		...config,
		...(config.nsec ? { nsec: REDACTED } : {}),
		...(config.bunker
			? {
					bunker: {
						...config.bunker,
						...(config.bunker.clientSecretKey ? { clientSecretKey: REDACTED } : {}),
						...(config.bunker.secret ? { secret: REDACTED } : {}),
					},
				}
			: {}),
	};
}

/**
 * Get the Redshift config directory path.
 * Respects REDSHIFT_CONFIG_DIR env var for testing.
 */
export function getConfigDir(): string {
	if (process.env.REDSHIFT_CONFIG_DIR) {
		return process.env.REDSHIFT_CONFIG_DIR;
	}
	const homeDir = process.env.HOME || process.env.USERPROFILE || '';
	return join(homeDir, '.redshift');
}

/**
 * Ensure the config directory exists with restrictive permissions.
 *
 * SECURITY: The config directory may contain sensitive credentials (nsec)
 * when the system keychain is unavailable. Directory permissions are set
 * to 0o700 (owner-only access) to prevent other users from listing or
 * accessing config files.
 */
function ensureConfigDir(): void {
	const configDir = getConfigDir();
	if (!existsSync(configDir)) {
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
	}
	const stats = lstatSync(configDir);
	if (stats.isSymbolicLink() || !stats.isDirectory()) {
		throw new ConfigError(
			'Config directory must be a real directory, not a symbolic link',
			configDir,
		);
	}
	// Ensure permissions are correct even if directory already existed
	chmodSync(configDir, 0o700);
}

/**
 * Atomically write a config file with 0o600 permissions from creation (no pre-chmod race window)
 * and refuse to follow symlinks.
 */
async function writeConfig(config: Config): Promise<void> {
	ensureConfigDir();
	const configDir = getConfigDir();
	const configPath = join(configDir, CONFIG_FILE);
	if (existsSync(configPath)) {
		const existing = lstatSync(configPath);
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new ConfigError('Config file must be a regular file, not a symbolic link', configPath);
		}
	}
	const validated = validateGlobalConfig(config);
	const payload = JSON.stringify(validated, null, 2);
	const tmpPath = join(configDir, `.${CONFIG_FILE}.${randomBytes(8).toString('hex')}.tmp`);
	const fd = openSync(
		tmpPath,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		writeSync(fd, payload, undefined, 'utf8');
	} catch (error) {
		closeSync(fd);
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failure
		}
		throw error;
	}
	closeSync(fd);
	chmodSync(tmpPath, 0o600);
	renameSync(tmpPath, configPath);
}

function assertNoPlaintextCredentials(config: Config) {
	if (config.nsec || config.bunker?.clientSecretKey || config.bunker?.secret) {
		throw new ConfigError(
			'Plaintext credentials cannot be saved in config; use the system keychain or command-scoped REDSHIFT_NSEC/REDSHIFT_BUNKER.',
			join(getConfigDir(), CONFIG_FILE),
		);
	}
}

/** Save non-secret global configuration to ~/.redshift/config.json. */
export async function saveConfig(config: Config): Promise<void> {
	assertNoPlaintextCredentials(config);
	await writeConfig(config);
}

/**
 * Load global config from ~/.redshift/config.json
 * Returns empty config if file doesn't exist.
 */
export async function loadConfig(): Promise<Config> {
	const configPath = join(getConfigDir(), CONFIG_FILE);

	if (!existsSync(configPath)) {
		return {};
	}

	const file = Bun.file(configPath);
	const content = await file.text();
	const parsed = JSON.parse(content);
	if (typeof parsed !== 'object' || parsed === null) {
		throw new ConfigError('Invalid config: expected an object', configPath);
	}
	return validateGlobalConfig(parsed as Config);
}

/**
 * Get the private key (nsec) from available sources.
 * Priority: ENV > Keychain > Config file
 *
 * @returns The nsec and its source, or null if not found
 */
function withoutLegacyNsec(config: Config): Config {
	const { nsec: _nsec, ...sanitized } = config;
	return sanitized;
}

function withoutLegacyBunkerSecrets(config: Config): Config {
	const { nsec: _nsec, ...withoutNsec } = config;
	if (!config.bunker) return withoutNsec;
	const { clientSecretKey: _clientSecretKey, secret: _secret, ...pointer } = config.bunker;
	return { ...withoutNsec, bunker: pointer };
}

async function resolveStoredNsec(config: Config): Promise<PrivateKeyResult | null> {
	if (config.authMethod && config.authMethod !== 'nsec') {
		return null;
	}
	const keychainNsec = await getNsecFromKeychain();
	if (keychainNsec && validateNsec(keychainNsec)) {
		if (config.nsec) await writeConfig(withoutLegacyNsec(config));
		return { nsec: keychainNsec, source: 'keychain' };
	}
	if (!config.nsec) {
		return keychainNsec ? { nsec: keychainNsec, source: 'keychain' } : null;
	}
	if (!validateNsec(config.nsec)) {
		throw new ConfigError(
			'Legacy config contains an invalid nsec. Re-authenticate or use REDSHIFT_NSEC for command-scoped authentication.',
			join(getConfigDir(), CONFIG_FILE),
		);
	}
	if (!(await storeNsecInKeychain(config.nsec))) {
		throw new ConfigError(
			'Legacy plaintext nsec could not be migrated because the system keychain is unavailable. Use REDSHIFT_NSEC for command-scoped authentication.',
			join(getConfigDir(), CONFIG_FILE),
		);
	}
	const migratedNsec = config.nsec;
	await writeConfig(withoutLegacyNsec(config));
	return { nsec: migratedNsec, source: 'keychain' };
}

/** Resolve an nsec from command scope or secure storage, migrating legacy plaintext once. */
export async function getPrivateKey(): Promise<PrivateKeyResult | null> {
	const envNsec = process.env.REDSHIFT_NSEC;
	if (envNsec) return { nsec: envNsec, source: 'env' };
	return resolveStoredNsec(await loadConfig());
}

/**
 * Save project-specific config to redshift.yaml in the given directory.
 */
export async function saveProjectConfig(projectDir: string, config: RedshiftConfig): Promise<void> {
	const configPath = join(projectDir, PROJECT_CONFIG_FILE);
	try {
		const existing = lstatSync(configPath);
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new ConfigError(
				'Project config must be a regular file, not a symbolic link',
				configPath,
			);
		}
	} catch (error) {
		if (!isEnoent(error)) {
			if (error instanceof ConfigError) throw error;
			throw new ConfigError('Failed to inspect project config path', configPath);
		}
	}
	const projectValidation = validateProjectId(config.project);
	if (!projectValidation.valid) {
		throw new ConfigError(`Invalid project config: ${projectValidation.error}`, configPath);
	}
	const environmentValidation = validateEnvironment(config.environment);
	if (!environmentValidation.valid) {
		throw new ConfigError(`Invalid environment config: ${environmentValidation.error}`, configPath);
	}
	const validated: RedshiftConfig = {
		...config,
		...(config.relays
			? {
					relays: normalizeRelayUrls(config.relays, 'project relay', {
						allowPrivateOrLoopback: false,
					}),
				}
			: {}),
	};
	const yaml = stringifyYaml(validated);
	const tmpPath = join(projectDir, `.${PROJECT_CONFIG_FILE}.${randomBytes(8).toString('hex')}.tmp`);
	const fd = openSync(
		tmpPath,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o644,
	);
	try {
		writeSync(fd, yaml, undefined, 'utf8');
	} catch (error) {
		closeSync(fd);
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failure
		}
		throw error;
	}
	closeSync(fd);
	try {
		renameSync(tmpPath, configPath);
	} catch (error) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failure
		}
		throw error;
	}
}

/**
 * Load project-specific config from redshift.yaml.
 * Returns null if file doesn't exist.
 */
export async function loadProjectConfig(projectDir: string): Promise<RedshiftConfig | null> {
	const configPath = join(projectDir, PROJECT_CONFIG_FILE);

	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(configPath);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw new ConfigError('Failed to inspect project config', configPath);
	}

	if (stats.isSymbolicLink() || !stats.isFile()) {
		throw new ConfigError('Project config must be a regular file, not a symbolic link', configPath);
	}
	if (stats.size > MAX_PROJECT_CONFIG_BYTES) {
		throw new ConfigError(
			`Project config exceeds maximum allowed size (${MAX_PROJECT_CONFIG_BYTES} bytes)`,
			configPath,
		);
	}

	let content: string;
	let fd: number | null = null;
	try {
		fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW);
		const fdStats = fstatSync(fd);
		if (!fdStats.isFile()) {
			throw new ConfigError('Project config must be a regular file', configPath);
		}
		if (fdStats.size > MAX_PROJECT_CONFIG_BYTES) {
			throw new ConfigError(
				`Project config exceeds maximum allowed size (${MAX_PROJECT_CONFIG_BYTES} bytes)`,
				configPath,
			);
		}
		content = readFileSync(fd, 'utf8');
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError('Failed to read project config', configPath);
	} finally {
		if (fd !== null) closeSync(fd);
	}

	let parsed: unknown;
	try {
		parsed = parseYaml(content, {
			maxAliasCount: 0,
			merge: false,
			resolveKnownTags: false,
			schema: 'failsafe',
			prettyErrors: false,
			logLevel: 'error',
		});
	} catch (error) {
		const message = stripControlChars(error instanceof Error ? error.message : String(error));
		throw new ConfigError(`Invalid project config YAML: ${message}`, configPath);
	}

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new ConfigError('Invalid project config: expected an object', configPath);
	}
	const config = parsed as Record<string, unknown>;
	if (typeof config.project !== 'string' || !config.project) {
		throw new ConfigError(
			'Invalid project config: "project" must be a non-empty string',
			configPath,
		);
	}
	if (typeof config.environment !== 'string' || !config.environment) {
		throw new ConfigError(
			'Invalid project config: "environment" must be a non-empty string',
			configPath,
		);
	}
	const projectValidation = validateProjectId(config.project);
	if (!projectValidation.valid) {
		throw new ConfigError(`Invalid project config: ${projectValidation.error}`, configPath);
	}
	const environmentValidation = validateEnvironment(config.environment);
	if (!environmentValidation.valid) {
		throw new ConfigError(`Invalid environment config: ${environmentValidation.error}`, configPath);
	}
	if (config.relays !== undefined && !Array.isArray(config.relays)) {
		throw new ConfigError('Invalid project config: "relays" must be an array of URLs', configPath);
	}
	const relays = config.relays
		? normalizeRelayUrls(config.relays as string[], 'project relay', {
				allowPrivateOrLoopback: false,
			})
		: undefined;
	return {
		project: config.project,
		environment: config.environment,
		...(relays ? { relays } : {}),
	};
}

/**
 * Get relay configuration status, including the source of the active relay set.
 */
export async function getRelayConfigStatus(): Promise<RelayConfigStatus> {
	const config = await loadConfig();

	if (Array.isArray(config.relays) && config.relays.length > 0) {
		return { relays: config.relays, source: 'custom' };
	}

	// Default public relays (from shared @redshift/crypto package)
	return { relays: [...DEFAULT_RELAYS], source: 'default' };
}

/**
 * Get default relay URLs.
 * Returns config relays or fallback defaults.
 */
export async function getRelays(): Promise<string[]> {
	const status = await getRelayConfigStatus();
	return status.relays;
}

/**
 * Get relay URLs trusted for automatic NIP-42 AUTH signing.
 * Always includes the managed Redshift relay plus any relays explicitly configured
 * in the user's global config (never relays from an untrusted project redshift.yaml).
 */
export async function getAuthRelays(): Promise<string[]> {
	const status = await getRelayConfigStatus();
	const trusted = new Set<string>(['wss://relay.redshiftapp.com/']);
	if (status.source === 'custom') {
		for (const relay of status.relays) {
			trusted.add(relay);
		}
	}
	return [...trusted];
}

/**
 * Get auth credentials from available sources.
 * Priority: ENV (nsec) > Keychain > Config (nsec or bunker)
 *
 * @returns Auth result or null if not authenticated
 */
export async function getAuth(): Promise<AuthResult | null> {
	// 1. Check environment variable (CI/CD mode - nsec only)
	const envNsec = process.env.REDSHIFT_NSEC;
	if (envNsec) {
		return { method: 'nsec', nsec: envNsec, source: 'env' };
	}

	// 2. Check bunker URL in env (for CI/CD with bunker)
	const envBunker = process.env.REDSHIFT_BUNKER;
	if (envBunker) {
		// Parse bunker URL from env without leaking query parameters or pairing secrets
		// Format: bunker://<pubkey>?relay=...&secret=...
		let url: URL;
		let bunkerPubkey: string;
		let relays: string[];
		let secret: string | null;
		try {
			url = new URL(envBunker);
			if (url.protocol !== 'bunker:') {
				throw new ConfigError('REDSHIFT_BUNKER must use the bunker:// scheme');
			}
			bunkerPubkey = url.hostname || url.pathname.replace('//', '');
			if (!bunkerPubkey) {
				throw new ConfigError('REDSHIFT_BUNKER is missing a bunker public key');
			}
			relays = normalizeRelayUrls(url.searchParams.getAll('relay'), 'bunker relay');
			secret = url.searchParams.get('secret');
		} catch (error) {
			throw new ConfigError(`Invalid REDSHIFT_BUNKER: ${redactBunkerErrorMessage(error)}`);
		}

		const bunkerAuth: BunkerAuth = {
			bunkerPubkey,
			relays,
			clientSecretKey: Buffer.from(generateSecretKey()).toString('hex'),
		};
		if (secret) {
			bunkerAuth.secret = secret;
		}

		return {
			method: 'bunker',
			bunker: bunkerAuth,
			source: 'env',
		};
	}

	// 3. Check config for explicit bunker auth before falling back to keychain nsec.
	// This prevents a previous local nsec from silently overriding a bunker login.
	const config = await loadConfig();

	if (config.authMethod === 'bunker' && config.bunker) {
		let clientSecretKey = await getBunkerKeyFromKeychain();
		if (clientSecretKey && /^[0-9a-f]{64}$/i.test(clientSecretKey)) {
			if (config.bunker.clientSecretKey || config.bunker.secret) {
				await writeConfig(withoutLegacyBunkerSecrets(config));
			}
		} else if (config.bunker.clientSecretKey) {
			if (!/^[0-9a-f]{64}$/i.test(config.bunker.clientSecretKey)) {
				throw new ConfigError(
					'Legacy config contains an invalid bunker client key. Re-authenticate with `redshift login --force --bunker-stdin`.',
					join(getConfigDir(), CONFIG_FILE),
				);
			}
			if (!(await storeBunkerKeyInKeychain(config.bunker.clientSecretKey))) {
				throw new ConfigError(
					'Legacy plaintext bunker client key could not be migrated because the system keychain is unavailable. Re-authenticate with `redshift login --force --bunker-stdin` or use REDSHIFT_BUNKER for command-scoped authentication.',
					join(getConfigDir(), CONFIG_FILE),
				);
			}
			clientSecretKey = config.bunker.clientSecretKey;
			await writeConfig(withoutLegacyBunkerSecrets(config));
		}
		if (!clientSecretKey || !/^[0-9a-f]{64}$/i.test(clientSecretKey)) {
			throw new ConfigError(
				'Bunker client key is missing. Run `redshift login --force --bunker-stdin` or use REDSHIFT_BUNKER for command-scoped authentication.',
				join(getConfigDir(), CONFIG_FILE),
			);
		}
		const sanitized = withoutLegacyBunkerSecrets(config);
		return {
			method: 'bunker',
			bunker: { ...sanitized.bunker!, clientSecretKey },
			source: 'keychain',
		};
	}

	const storedNsec = await resolveStoredNsec(config);
	return storedNsec ? { method: 'nsec', ...storedNsec } : null;
}

/**
 * Save bunker auth to config
 */
export async function saveBunkerAuth(bunker: BunkerAuth): Promise<void> {
	if (bunker.clientSecretKey || bunker.secret) {
		throw new ConfigError('Bunker credentials cannot be persisted in config.');
	}
	const config = await loadConfig();
	config.authMethod = 'bunker';
	config.bunker = {
		bunkerPubkey: bunker.bunkerPubkey,
		relays: bunker.relays,
		...(bunker.userPubkey ? { userPubkey: bunker.userPubkey } : {}),
	};
	delete config.nsec;
	await saveConfig(config);
}

async function clearKeychainCredentialsOrFail(config: Config): Promise<void> {
	const [existingNsec, existingBunker] = await Promise.all([
		getNsecFromKeychain(),
		getBunkerKeyFromKeychain(),
	]);
	const mayHaveNsec = existingNsec !== null || config.authMethod === 'nsec' || Boolean(config.nsec);
	const mayHaveBunker =
		existingBunker !== null || config.authMethod === 'bunker' || Boolean(config.bunker);

	const [nsecDeleted, bunkerDeleted] = await Promise.all([
		deleteNsecFromKeychain(),
		deleteBunkerKeyFromKeychain(),
	]);

	if (mayHaveNsec && !nsecDeleted) {
		throw new ConfigError(
			'Failed to remove stored nsec from the system keychain; credentials may still be active.',
			join(getConfigDir(), CONFIG_FILE),
		);
	}
	if (mayHaveBunker && !bunkerDeleted) {
		throw new ConfigError(
			'Failed to remove stored bunker key from the system keychain; credentials may still be active.',
			join(getConfigDir(), CONFIG_FILE),
		);
	}
}

/**
 * Clear all auth from config and keychain
 */
export async function resetConfig(): Promise<void> {
	const config = await loadConfig();
	await clearKeychainCredentialsOrFail(config);
	await saveConfig({});
}

export async function clearAuth(): Promise<void> {
	const config = await loadConfig();
	await clearKeychainCredentialsOrFail(config);

	// Clear from config file
	delete config.authMethod;
	delete config.nsec;
	delete config.bunker;
	await saveConfig(config);
}
