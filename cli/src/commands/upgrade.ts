/**
 * Upgrade Command - Self-update the CLI binary
 *
 * Downloads the latest version from GitHub releases and replaces the current binary.
 *
 * L5: Journey-Validator - Seamless upgrade experience
 */

import { randomBytes } from 'node:crypto';
import {
	constants,
	chmodSync,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { VERSION } from '../version';

const REPO = 'accolver/redshift';
const BINARY_NAME = 'redshift';
const RELEASE_WORKFLOW = `${REPO}/.github/workflows/release.yml`;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const STRICT_TAG_PATTERN = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REPORTED_VERSION_PATTERN = /^redshift v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const ALLOWED_GITHUB_DOWNLOAD_HOSTS = new Set([
	'github.com',
	'api.github.com',
	'uploads.github.com',
	'codeload.github.com',
	'objects.githubusercontent.com',
	'release-assets.githubusercontent.com',
	'github-releases.githubusercontent.com',
]);

function isLoopbackUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
		const host = parsed.hostname.toLowerCase();
		return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
	} catch {
		return false;
	}
}

function isTestOverrideEnabled(): boolean {
	// Read NODE_ENV dynamically so `bun build --compile` does not constant-fold it at build time.
	const nodeEnvKey = ['NODE', 'ENV'].join('_');
	const env = process.env as Record<string, string | undefined>;
	return env[nodeEnvKey] === 'test' && env.REDSHIFT_ENABLE_TEST_OVERRIDES === '1';
}

function githubApiBase() {
	if (isTestOverrideEnabled() && process.env.REDSHIFT_TEST_GITHUB_API_BASE) {
		const base = process.env.REDSHIFT_TEST_GITHUB_API_BASE.replace(/\/$/, '');
		if (!isLoopbackUrl(base)) {
			throw new Error('Test GitHub API override must target a loopback origin');
		}
		return base;
	}
	return 'https://api.github.com';
}

export function githubApiHeaders(apiBase: string, token?: string) {
	const headers: Record<string, string> = {
		Accept: 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28',
	};
	const normalizedToken = token?.trim();
	if (apiBase === 'https://api.github.com' && normalizedToken) {
		headers.Authorization = `Bearer ${normalizedToken}`;
	}
	return headers;
}

async function fetchGitHubApi(path: string) {
	const apiBase = githubApiBase();
	return fetch(`${apiBase}${path}`, {
		headers: githubApiHeaders(apiBase, process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
}

export interface UpgradeOptions {
	force?: boolean;
	version?: string;
}

export interface GitHubRelease {
	tag_name: string;
	draft?: boolean;
	prerelease?: boolean;
	assets: Array<{
		name: string;
		browser_download_url: string;
	}>;
}

export function validateReleaseTag(tag: string): string {
	if (typeof tag !== 'string' || !STRICT_TAG_PATTERN.test(tag)) {
		throw new Error(`Invalid release tag format: expected semver tag (e.g. v1.2.3)`);
	}
	return tag;
}

export function assertPublishedRelease(release: GitHubRelease): void {
	if (release.draft !== false || release.prerelease !== false) {
		throw new Error(
			`Refusing to install draft or prerelease version (${release.tag_name}); only published stable releases are allowed.`,
		);
	}
}

/**
 * Get the current binary path without trusting PATH lookup (which can be hijacked).
 */
function getCurrentBinaryPath(): string {
	const execPath = process.execPath;
	const execName = basename(execPath).toLowerCase();
	const isRuntimeInterpreter =
		execName === 'bun' || execName === 'bun.exe' || execName === 'node' || execName === 'node.exe';
	const argv1 = process.argv[1];
	const isSourceScript = Boolean(
		argv1 && (argv1.includes('node_modules') || argv1.endsWith('.ts') || argv1.endsWith('.js')),
	);

	if (!isRuntimeInterpreter && !isSourceScript && execPath) {
		try {
			return realpathSync(execPath);
		} catch {
			return execPath;
		}
	}

	// Default locations when running from source
	const homeDir = process.env.HOME || process.env.USERPROFILE || '';
	return join(homeDir, '.local', 'bin', BINARY_NAME);
}

/**
 * Detect the current OS.
 */
export function detectOS(platform: NodeJS.Platform = process.platform): string {
	switch (platform) {
		case 'darwin':
			return 'darwin';
		case 'linux':
			return 'linux';
		case 'win32':
			throw new Error('Windows binaries are not currently published');
		default:
			throw new Error(`Unsupported operating system: ${platform}`);
	}
}

/**
 * Detect the current architecture.
 */
export function detectArch(): string {
	switch (process.arch) {
		case 'x64':
			return 'x64';
		case 'arm64':
			return 'arm64';
		default:
			throw new Error(`Unsupported architecture: ${process.arch}`);
	}
}

/**
 * Fetch the latest release info from GitHub.
 */
async function fetchLatestRelease(): Promise<GitHubRelease> {
	const response = await fetchGitHubApi(`/repos/${REPO}/releases/latest`);

	if (!response.ok) {
		throw new Error(`Failed to fetch latest release: ${response.statusText}`);
	}

	const release = (await response.json()) as GitHubRelease;
	validateReleaseTag(release.tag_name);
	assertPublishedRelease(release);
	return release;
}

/**
 * Fetch a specific release by tag.
 */
export async function fetchReleaseByTag(tag: string): Promise<GitHubRelease> {
	const validatedTag = validateReleaseTag(tag);
	const response = await fetchGitHubApi(
		`/repos/${REPO}/releases/tags/${encodeURIComponent(validatedTag)}`,
	);

	if (!response.ok) {
		throw new Error(`Failed to fetch release ${validatedTag}: ${response.statusText}`);
	}

	const release = (await response.json()) as GitHubRelease;
	validateReleaseTag(release.tag_name);
	if (release.tag_name !== validatedTag) {
		throw new Error(
			`Release tag mismatch: requested ${validatedTag}, received ${release.tag_name}`,
		);
	}
	assertPublishedRelease(release);
	return release;
}

interface GitRefResponse {
	object?: {
		type?: unknown;
		sha?: unknown;
	};
}

export async function fetchReleaseSourceDigest(tag: string): Promise<string> {
	const validatedTag = validateReleaseTag(tag);
	const refResponse = await fetchGitHubApi(
		`/repos/${REPO}/git/ref/tags/${encodeURIComponent(validatedTag)}`,
	);
	if (!refResponse.ok) {
		throw new Error(
			`Failed to resolve tag ref for release ${validatedTag}: ${refResponse.statusText}`,
		);
	}
	let current = (await refResponse.json()) as GitRefResponse;
	for (let depth = 0; depth < 3; depth++) {
		const objType = current.object?.type;
		const objSha = current.object?.sha;
		if (typeof objSha !== 'string' || !SHA_PATTERN.test(objSha)) {
			throw new Error(`Invalid git object SHA for release tag ${validatedTag}`);
		}
		if (objType === 'commit') {
			return objSha;
		}
		if (objType === 'tag') {
			const tagResponse = await fetchGitHubApi(
				`/repos/${REPO}/git/tags/${encodeURIComponent(objSha)}`,
			);
			if (!tagResponse.ok) {
				throw new Error(
					`Failed to dereference annotated tag ${validatedTag}: ${tagResponse.statusText}`,
				);
			}
			current = (await tagResponse.json()) as GitRefResponse;
			continue;
		}
		throw new Error(`Release tag ${validatedTag} does not point to a commit`);
	}
	throw new Error(`Release tag ${validatedTag} exceeded maximum tag dereference depth`);
}

export function validateDownloadUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error('Invalid download URL');
	}
	if (parsed.username || parsed.password) {
		throw new Error('Refusing download URL with embedded credentials');
	}
	if (isTestOverrideEnabled() && isLoopbackUrl(parsed.href)) {
		return parsed;
	}
	if (parsed.protocol !== 'https:') {
		throw new Error(`Refusing non-HTTPS download URL: ${parsed.protocol}`);
	}
	const host = parsed.hostname.toLowerCase();
	if (!ALLOWED_GITHUB_DOWNLOAD_HOSTS.has(host)) {
		throw new Error(`Refusing download URL from untrusted host: ${host}`);
	}
	return parsed;
}

function isRedirectStatus(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Download a file from URL to a local path with protocol, host-allowlist,
 * manual redirect validation, timeout, and size bounds.
 */
export async function downloadFile(
	url: string,
	destPath: string,
	maxBytes: number = MAX_DOWNLOAD_BYTES,
): Promise<void> {
	let currentUrl = validateDownloadUrl(url).href;
	let response: Response | null = null;

	for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
		const res = await fetch(currentUrl, {
			redirect: 'manual',
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		});
		if (isRedirectStatus(res.status)) {
			if (hop === MAX_DOWNLOAD_REDIRECTS) {
				throw new Error(`Download exceeded maximum redirects (${MAX_DOWNLOAD_REDIRECTS})`);
			}
			const location = res.headers.get('location');
			if (!location) {
				throw new Error('Download redirect response is missing Location header');
			}
			const nextUrl = new URL(location, currentUrl).href;
			currentUrl = validateDownloadUrl(nextUrl).href;
			continue;
		}
		response = res;
		break;
	}

	if (!response) {
		throw new Error('Failed to resolve download response');
	}

	if (!response.ok) {
		throw new Error(`Failed to download: ${response.statusText}`);
	}

	const contentLengthHeader = response.headers.get('content-length');
	if (contentLengthHeader) {
		const declaredBytes = Number(contentLengthHeader);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			throw new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`);
		}
	}

	const fd = openSync(
		destPath,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	let totalBytes = 0;
	try {
		if (response.body) {
			const reader = response.body.getReader();
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				totalBytes += value.byteLength;
				if (totalBytes > maxBytes) {
					await reader.cancel();
					throw new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`);
				}
				writeSync(fd, value);
			}
		} else {
			const buffer = new Uint8Array(await response.arrayBuffer());
			if (buffer.byteLength > maxBytes) {
				throw new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`);
			}
			writeSync(fd, buffer);
		}
	} catch (error) {
		closeSync(fd);
		try {
			unlinkSync(destPath);
		} catch {
			// Ignore cleanup error
		}
		throw error;
	}
	closeSync(fd);
}

interface AttestationCommandResult {
	exitCode: number;
	stdout?: { toString(): string };
	stderr: { toString(): string };
}

type AttestationCommandRunner = (command: string[]) => AttestationCommandResult;

export interface SmokeTestOptions {
	expectedVersion?: string;
	currentVersion?: string;
	force?: boolean;
	run?: AttestationCommandRunner;
}

export function verifyArtifactAttestation(
	artifactPath: string,
	sourceDigest: string,
	run: AttestationCommandRunner = (command) => Bun.spawnSync(command),
): void {
	if (!SHA_PATTERN.test(sourceDigest)) {
		throw new Error('Invalid release source digest');
	}
	const result = run([
		'gh',
		'attestation',
		'verify',
		artifactPath,
		'--repo',
		REPO,
		'--signer-workflow',
		RELEASE_WORKFLOW,
		'--source-digest',
		sourceDigest,
		'--deny-self-hosted-runners',
	]);
	if (result.exitCode !== 0) {
		const detail = result.stderr.toString().trim();
		throw new Error(
			`Artifact attestation verification failed${detail ? `: ${detail}` : ''}. Install a current GitHub CLI and retry.`,
		);
	}
}

export function smokeTestDownloadedBinary(
	artifactPath: string,
	optionsOrRun: AttestationCommandRunner | SmokeTestOptions = (command) => Bun.spawnSync(command),
): void {
	const opts: SmokeTestOptions =
		typeof optionsOrRun === 'function' ? { run: optionsOrRun } : optionsOrRun;
	const run = opts.run ?? ((command) => Bun.spawnSync(command));
	const result = run([artifactPath, '--version']);
	if (result.exitCode !== 0) {
		const detail = result.stderr.toString().trim();
		throw new Error(`Downloaded binary smoke test failed${detail ? `: ${detail}` : ''}`);
	}
	if (opts.expectedVersion !== undefined) {
		const stdout = result.stdout?.toString().trim() ?? '';
		const match = REPORTED_VERSION_PATTERN.exec(stdout);
		if (!match?.[1]) {
			throw new Error(
				`Downloaded binary reported unexpected --version output: "${stdout.slice(0, 80)}"`,
			);
		}
		const reportedVersion = match[1];
		if (reportedVersion !== opts.expectedVersion) {
			throw new Error(
				`Downloaded binary version mismatch: expected v${opts.expectedVersion}, binary reported v${reportedVersion}`,
			);
		}
		if (
			!opts.force &&
			opts.currentVersion &&
			compareVersions(opts.currentVersion, reportedVersion) > 0
		) {
			throw new Error(
				`Refusing silent downgrade from v${opts.currentVersion} to v${reportedVersion} without --force`,
			);
		}
	}
}

export interface AtomicReplacementOperations {
	copyFile(source: string, destination: string): void;
	rename(source: string, destination: string): void;
	unlink(path: string): void;
}

function copyFileSafelyExclusive(source: string, destination: string): void {
	const srcFd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
	let dstFd: number | null = null;
	try {
		const srcStat = fstatSync(srcFd);
		if (!srcStat.isFile()) {
			throw new Error('Installed binary must be a regular file');
		}
		const bytes = readFileSync(srcFd);
		dstFd = openSync(
			destination,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o700,
		);
		writeSync(dstFd, bytes);
	} catch (error) {
		if (dstFd !== null) {
			closeSync(dstFd);
			dstFd = null;
			try {
				unlinkSync(destination);
			} catch {
				// Ignore cleanup error
			}
		}
		throw error;
	} finally {
		closeSync(srcFd);
		if (dstFd !== null) closeSync(dstFd);
	}
}

const atomicReplacementOperations: AtomicReplacementOperations = {
	copyFile: copyFileSafelyExclusive,
	rename: renameSync,
	unlink: unlinkSync,
};

function isMissingFileError(error: unknown) {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function replaceBinaryAtomically(
	candidatePath: string,
	binaryPath: string,
	operations: AtomicReplacementOperations = atomicReplacementOperations,
) {
	const backupPath = join(
		dirname(binaryPath),
		`.${basename(binaryPath)}.backup-${randomBytes(8).toString('hex')}`,
	);
	let hasBackup = false;
	try {
		operations.copyFile(binaryPath, backupPath);
		hasBackup = true;
	} catch (error) {
		if (!isMissingFileError(error)) throw error;
	}

	try {
		operations.rename(candidatePath, binaryPath);
	} catch (error) {
		if (hasBackup) {
			operations.rename(backupPath, binaryPath);
		}
		try {
			operations.unlink(candidatePath);
		} catch {
			// Candidate may already be absent after a failed filesystem operation.
		}
		throw error;
	}

	if (hasBackup) {
		try {
			operations.unlink(backupPath);
		} catch {
			// The installed binary is valid; a stale backup can be removed manually.
		}
	}
}

/**
 * Get current installed version from package.json.
 */
function getCurrentVersion(): string {
	return VERSION;
}

/**
 * Extract version number from a tag name.
 * Rejects path traversal or control characters.
 * Handles formats like: "v0.3.0", "redshift-v0.3.0", "vredshift-v0.3.0"
 */
export function extractVersion(tagName: string): string {
	if (
		typeof tagName !== 'string' ||
		tagName.length === 0 ||
		tagName.includes('/') ||
		tagName.includes('\\') ||
		tagName.includes('..') ||
		/[\x00-\x1f\x7f-\x9f]/.test(tagName)
	) {
		throw new Error('Invalid release tag name');
	}
	// Match version pattern: digits.digits.digits (with optional v prefix anywhere)
	const match = tagName.match(/v?(\d+\.\d+\.\d+)/);
	if (match?.[1]) {
		return match[1];
	}
	return tagName.replace(/^v/, '');
}

export function parseTrustedChecksum(manifest: string, assetName: string) {
	const matchingHashes: string[] = [];
	for (const line of manifest.split('\n')) {
		if (!line.trim()) continue;
		const match = line.match(/^(\S+)\s+\*?(\S+)$/);
		if (match?.[2] === assetName && match[1]) matchingHashes.push(match[1]);
	}
	if (matchingHashes.length !== 1) {
		throw new Error(`Trusted manifest must contain exactly one checksum for ${assetName}`);
	}
	const hash = matchingHashes[0];
	if (!hash || !/^[0-9a-f]{64}$/.test(hash)) {
		throw new Error(`Trusted manifest checksum for ${assetName} is not canonical SHA-256`);
	}
	return hash;
}

/**
 * Execute the upgrade command.
 */
export async function upgradeCommand(options: UpgradeOptions): Promise<void> {
	const currentVersion = getCurrentVersion();
	const temporaryPaths = new Set<string>();

	console.log('Redshift CLI Upgrade');
	console.log('====================\n');
	console.log(`Current version: v${currentVersion}`);

	try {
		// Fetch release info
		console.log('Checking for updates...');
		const release = options.version
			? await fetchReleaseByTag(options.version)
			: await fetchLatestRelease();

		const latestVersion = extractVersion(release.tag_name);

		if (latestVersion === currentVersion && !options.force) {
			console.log(`\n✓ Already on the latest version (v${currentVersion})`);
			return;
		}

		if (!options.force && compareVersions(currentVersion, latestVersion) > 0) {
			console.log(
				`\n⚠️  Installed version (v${currentVersion}) is newer than latest release (v${latestVersion})`,
			);
			console.log('Use --force to downgrade.');
			return;
		}

		console.log(`Latest version: v${latestVersion}`);

		// Find the right asset for this platform
		const os = detectOS();
		const arch = detectArch();
		const assetName = `${BINARY_NAME}-${os}-${arch}`;

		const matchingAssets = release.assets.filter((asset) => asset.name === assetName);
		if (matchingAssets.length !== 1) {
			throw new Error(
				matchingAssets.length === 0
					? `No binary available for ${os}/${arch}`
					: `Release contains duplicate ${assetName} assets`,
			);
		}
		const asset = matchingAssets[0];
		if (!asset) throw new Error(`No binary available for ${os}/${arch}`);

		const sourceDigest = await fetchReleaseSourceDigest(release.tag_name);
		const binaryPath = getCurrentBinaryPath();
		const installDirectory = dirname(binaryPath);
		mkdirSync(installDirectory, { recursive: true, mode: 0o700 });
		// Keep the candidate on the destination filesystem so rename remains atomic,
		// without interpolating untrusted release metadata into the filename.
		const tempPath = join(installDirectory, `.${BINARY_NAME}-${crypto.randomUUID()}`);
		temporaryPaths.add(tempPath);
		console.log(`\nDownloading v${latestVersion}...`);
		await downloadFile(asset.browser_download_url, tempPath);

		try {
			verifyArtifactAttestation(tempPath, sourceDigest);
			console.log('GitHub artifact attestation verified.');
		} catch (error) {
			unlinkSync(tempPath);
			throw error;
		}

		const checksumAssets = release.assets.filter((asset) => asset.name === 'checksums.txt');
		if (checksumAssets.length !== 1 || !checksumAssets[0]) {
			throw new Error('Release must contain exactly one checksums.txt asset');
		}
		const manifestPath = `${tempPath}.checksums.txt`;
		temporaryPaths.add(manifestPath);
		await downloadFile(checksumAssets[0].browser_download_url, manifestPath);
		verifyArtifactAttestation(manifestPath, sourceDigest);
		const expectedHash = parseTrustedChecksum(await Bun.file(manifestPath).text(), assetName);
		const fileBuffer = await Bun.file(tempPath).arrayBuffer();
		const actualHash = new Bun.CryptoHasher('sha256').update(fileBuffer).digest('hex');
		if (actualHash !== expectedHash) {
			throw new Error(
				`Checksum verification failed. Expected: ${expectedHash}, Got: ${actualHash}`,
			);
		}
		unlinkSync(manifestPath);
		temporaryPaths.delete(manifestPath);
		console.log('Checksum verified.');

		// Make executable
		chmodSync(tempPath, 0o755);
		try {
			smokeTestDownloadedBinary(tempPath, {
				expectedVersion: latestVersion,
				currentVersion,
				force: options.force === true,
			});
			console.log('Downloaded binary smoke test passed.');
		} catch (error) {
			unlinkSync(tempPath);
			throw error;
		}

		// Replace the current binary only after every verification succeeds.
		console.log(`Installing to ${binaryPath}...`);
		replaceBinaryAtomically(tempPath, binaryPath);
		temporaryPaths.delete(tempPath);
		console.log(`\n✓ Successfully upgraded to v${latestVersion}`);
	} catch (error) {
		for (const temporaryPath of temporaryPaths) {
			try {
				unlinkSync(temporaryPath);
			} catch {
				// Candidate was already moved or removed.
			}
		}
		console.error('\nUpgrade failed:', error instanceof Error ? error.message : error);
		console.error('\nYou can manually upgrade by running:');
		console.error('  curl -fsSL https://redshiftapp.com/install | sh');
		process.exit(1);
	}
}

/**
 * Compare two semver version strings.
 * Returns: -1 if a < b, 0 if a === b, 1 if a > b
 */
export function compareVersions(a: string, b: string): number {
	const partsA = a.split('.').map(Number);
	const partsB = b.split('.').map(Number);

	for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
		const numA = partsA[i] || 0;
		const numB = partsB[i] || 0;

		if (numA < numB) return -1;
		if (numA > numB) return 1;
	}

	return 0;
}
