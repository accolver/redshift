/**
 * Keychain Integration - Secure credential storage
 *
 * L2: Function-Author - Keychain operations
 * L4: Integration-Contractor - OS keychain APIs
 *
 * Uses Bun.secrets for cross-platform keychain access:
 * - macOS: Keychain Services
 * - Windows: Windows Credential Manager
 * - Linux: libsecret (GNOME Keyring, KWallet, etc.)
 */

/**
 * Service identifier for Redshift CLI credentials
 * Using reverse domain notation (UTI format) for best compatibility
 */
const KEYCHAIN_SERVICE = 'com.redshiftapp.cli';

/**
 * Credential names stored in keychain
 */
const KEYCHAIN_NSEC = 'nsec';
const KEYCHAIN_BUNKER_CLIENT_KEY = 'bunker-client-secret-key';
const TEST_MEMORY_KEYCHAIN_BACKEND = 'memory';
const TEST_FILE_KEYCHAIN_BACKEND = 'file';
const memoryKeychain = new Map<string, string>();

type TestKeychain = Record<string, string>;

function isSourceTestRuntime() {
	if (process.env.NODE_ENV !== 'test' || process.env.REDSHIFT_ENABLE_TEST_OVERRIDES !== '1') {
		return false;
	}
	// Never enable test keychain backends in compiled Bun binaries (/$bunfs/)
	if (
		typeof Bun !== 'undefined' &&
		typeof Bun.main === 'string' &&
		Bun.main.startsWith('/$bunfs/')
	) {
		return false;
	}
	const entry = process.argv[1] ?? '';
	if (entry.startsWith('/$bunfs/')) {
		return false;
	}
	return entry === 'test' || /\.[cm]?[jt]s$/.test(entry);
}

function useMemoryKeychain() {
	return (
		isSourceTestRuntime() &&
		process.env.REDSHIFT_TEST_KEYCHAIN_BACKEND === TEST_MEMORY_KEYCHAIN_BACKEND
	);
}

function getTestKeychainFile() {
	if (
		!isSourceTestRuntime() ||
		process.env.REDSHIFT_TEST_KEYCHAIN_BACKEND !== TEST_FILE_KEYCHAIN_BACKEND
	) {
		return null;
	}
	return process.env.REDSHIFT_TEST_KEYCHAIN_FILE ?? null;
}

async function readTestFileKeychain(path: string): Promise<TestKeychain> {
	const { constants } = await import('node:fs');
	const { lstat, open } = await import('node:fs/promises');
	const existing = await lstat(path).catch(() => null);
	if (!existing) return {};
	if (existing.isSymbolicLink() || !existing.isFile()) {
		throw new Error('Test keychain file must be a regular file, not a symbolic link');
	}
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const raw = await handle.readFile('utf8');
		const value: unknown = JSON.parse(raw);
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
		return value as TestKeychain;
	} finally {
		await handle.close();
	}
}

async function writeTestFileKeychain(path: string, credentials: TestKeychain) {
	const { randomBytes } = await import('node:crypto');
	const { constants } = await import('node:fs');
	const { lstat, mkdir, open, rename, unlink } = await import('node:fs/promises');
	const { basename, dirname, join } = await import('node:path');
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const existing = await lstat(path).catch(() => null);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new Error('Test keychain file must be a regular file, not a symbolic link');
	}
	const temporaryPath = join(
		dirname(path),
		`.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`,
	);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(
			temporaryPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		await handle.chmod(0o600);
		await handle.writeFile(JSON.stringify(credentials), 'utf8');
		await handle.close();
		handle = null;
		await rename(temporaryPath, path);
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		await unlink(temporaryPath).catch(() => {});
		throw error;
	}
}

async function setTestFileCredential(path: string, name: string, value?: string) {
	const credentials = await readTestFileKeychain(path);
	const key = memoryKey(name);
	if (value === undefined) delete credentials[key];
	else credentials[key] = value;
	await writeTestFileKeychain(path, credentials);
}

function isKeychainDisabled() {
	return process.env.REDSHIFT_DISABLE_KEYCHAIN === '1';
}

function memoryKey(name: string) {
	return `${KEYCHAIN_SERVICE}:${name}`;
}

/**
 * Check if keychain is available on this system
 */
export async function isKeychainAvailable(): Promise<boolean> {
	if (isKeychainDisabled()) return false;
	if (useMemoryKeychain() || getTestKeychainFile()) return true;
	// Bun.secrets is only available in Bun runtime
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return false;
	}

	try {
		// Try a get operation to test availability
		// This will fail gracefully if the keychain service isn't running
		await Bun.secrets.get({ service: KEYCHAIN_SERVICE, name: '__test__' });
		return true;
	} catch {
		// Keychain not available (e.g., no secret service on Linux)
		return false;
	}
}

/**
 * Store nsec in the system keychain
 *
 * @param nsec - The nsec (bech32 format) to store
 * @returns true if stored successfully, false if keychain unavailable
 */
export async function storeNsecInKeychain(nsec: string): Promise<boolean> {
	if (isKeychainDisabled()) return false;
	if (useMemoryKeychain()) {
		memoryKeychain.set(memoryKey(KEYCHAIN_NSEC), nsec);
		return true;
	}
	const testFile = getTestKeychainFile();
	if (testFile) {
		await setTestFileCredential(testFile, KEYCHAIN_NSEC, nsec);
		return true;
	}
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return false;
	}

	try {
		await Bun.secrets.set({
			service: KEYCHAIN_SERVICE,
			name: KEYCHAIN_NSEC,
			value: nsec,
		});
		return true;
	} catch (error) {
		// Report availability without exposing credential material; callers fail closed.
		console.error('Keychain storage failed:', error instanceof Error ? error.message : error);
		return false;
	}
}

/**
 * Retrieve nsec from the system keychain
 *
 * @returns The nsec if found, null if not found or keychain unavailable
 */
export async function getNsecFromKeychain(): Promise<string | null> {
	if (isKeychainDisabled()) return null;
	if (useMemoryKeychain()) return memoryKeychain.get(memoryKey(KEYCHAIN_NSEC)) ?? null;
	const testFile = getTestKeychainFile();
	if (testFile) {
		return (await readTestFileKeychain(testFile))[memoryKey(KEYCHAIN_NSEC)] ?? null;
	}
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return null;
	}

	try {
		const nsec = await Bun.secrets.get({
			service: KEYCHAIN_SERVICE,
			name: KEYCHAIN_NSEC,
		});
		return nsec;
	} catch {
		// Keychain unavailable or error - return null
		return null;
	}
}

/**
 * Delete nsec from the system keychain
 *
 * @returns true if deleted (or didn't exist), false if keychain unavailable
 */
export async function deleteNsecFromKeychain(): Promise<boolean> {
	if (isKeychainDisabled()) return false;
	if (useMemoryKeychain()) {
		memoryKeychain.delete(memoryKey(KEYCHAIN_NSEC));
		return true;
	}
	const testFile = getTestKeychainFile();
	if (testFile) {
		await setTestFileCredential(testFile, KEYCHAIN_NSEC);
		return true;
	}
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return false;
	}

	try {
		await Bun.secrets.delete({
			service: KEYCHAIN_SERVICE,
			name: KEYCHAIN_NSEC,
		});
		return true;
	} catch {
		// Keychain unavailable - return false
		return false;
	}
}

/**
 * Store bunker client secret key in the system keychain
 *
 * @param hexKey - The client secret key (hex encoded)
 * @returns true if stored successfully, false if keychain unavailable
 */
export async function storeBunkerKeyInKeychain(hexKey: string): Promise<boolean> {
	if (isKeychainDisabled()) return false;
	if (useMemoryKeychain()) {
		memoryKeychain.set(memoryKey(KEYCHAIN_BUNKER_CLIENT_KEY), hexKey);
		return true;
	}
	const testFile = getTestKeychainFile();
	if (testFile) {
		await setTestFileCredential(testFile, KEYCHAIN_BUNKER_CLIENT_KEY, hexKey);
		return true;
	}
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return false;
	}

	try {
		await Bun.secrets.set({
			service: KEYCHAIN_SERVICE,
			name: KEYCHAIN_BUNKER_CLIENT_KEY,
			value: hexKey,
		});
		return true;
	} catch (error) {
		console.error('Keychain storage failed:', error instanceof Error ? error.message : error);
		return false;
	}
}

/**
 * Retrieve bunker client secret key from the system keychain
 *
 * @returns The hex-encoded key if found, null if not found or keychain unavailable
 */
export async function getBunkerKeyFromKeychain(): Promise<string | null> {
	if (isKeychainDisabled()) return null;
	if (useMemoryKeychain()) {
		return memoryKeychain.get(memoryKey(KEYCHAIN_BUNKER_CLIENT_KEY)) ?? null;
	}
	const testFile = getTestKeychainFile();
	if (testFile) {
		return (await readTestFileKeychain(testFile))[memoryKey(KEYCHAIN_BUNKER_CLIENT_KEY)] ?? null;
	}
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return null;
	}

	try {
		const key = await Bun.secrets.get({
			service: KEYCHAIN_SERVICE,
			name: KEYCHAIN_BUNKER_CLIENT_KEY,
		});
		return key;
	} catch {
		return null;
	}
}

/**
 * Delete bunker client secret key from the system keychain
 *
 * @returns true if deleted (or didn't exist), false if keychain unavailable
 */
export async function deleteBunkerKeyFromKeychain(): Promise<boolean> {
	if (isKeychainDisabled()) return false;
	if (useMemoryKeychain()) {
		memoryKeychain.delete(memoryKey(KEYCHAIN_BUNKER_CLIENT_KEY));
		return true;
	}
	const testFile = getTestKeychainFile();
	if (testFile) {
		await setTestFileCredential(testFile, KEYCHAIN_BUNKER_CLIENT_KEY);
		return true;
	}
	if (typeof Bun === 'undefined' || !Bun.secrets) {
		return false;
	}

	try {
		await Bun.secrets.delete({
			service: KEYCHAIN_SERVICE,
			name: KEYCHAIN_BUNKER_CLIENT_KEY,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Get the keychain service name (for display/debugging)
 */
export function getKeychainServiceName(): string {
	return KEYCHAIN_SERVICE;
}
