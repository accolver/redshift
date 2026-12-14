/**
 * @vitest-environment jsdom
 */
/// <reference types="@testing-library/jest-dom" />
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockUiState, mockAllGiftWrapSecretsModel, mockGoto } = vi.hoisted(() => ({
	mockUiState: {
		isConnected: true,
		pubkey: 'a'.repeat(64) as string | null,
		privateKeyResolver: null as (() => Promise<Uint8Array | null>) | null,
		projects: [
			{
				id: 'proj-1',
				slug: 'proj-1',
				displayName: 'Project One',
				createdAt: 1,
				environments: [{ id: 'dev', slug: 'dev', name: 'Development', createdAt: 1 }],
			},
		],
	},
	mockAllGiftWrapSecretsModel: vi.fn(),
	mockGoto: vi.fn(),
}));

vi.mock('$app/navigation', () => ({
	goto: mockGoto,
}));

vi.mock('$lib/stores/auth.svelte', () => ({
	getAuthState: () => ({
		isConnected: mockUiState.isConnected,
		pubkey: mockUiState.isConnected ? mockUiState.pubkey : null,
		method: mockUiState.isConnected ? 'nsec' : 'none',
		error: null,
		profile: null,
	}),
	getPrivateKey: async () => {
		if (mockUiState.privateKeyResolver) return mockUiState.privateKeyResolver();
		return null;
	},
	getDecryptFn: () => null,
}));

vi.mock('$lib/stores/projects.svelte', () => ({
	getProjectsState: () => ({
		projects: mockUiState.projects,
		isLoading: false,
		error: null,
	}),
}));

vi.mock('$lib/stores/nostr.svelte', () => ({
	eventStore: {},
}));

vi.mock('$lib/models/gift-wrap-secrets', () => ({
	AllGiftWrapSecretsModel: mockAllGiftWrapSecretsModel,
}));

import ExportSecretsModal from '$lib/components/ExportSecretsModal.svelte';
import GlobalSearch from '$lib/components/GlobalSearch.svelte';

describe('UI, docs, and installer security hardening', () => {
	let clipboardWriteText: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		mockUiState.isConnected = true;
		mockUiState.pubkey = 'a'.repeat(64);
		mockUiState.privateKeyResolver = null;
		mockAllGiftWrapSecretsModel
			.mockReset()
			.mockReturnValue(
				of(new Map([['dev', [{ key: 'DB_SECRET', value: 'super-secret-plaintext' }]]])),
			);
		clipboardWriteText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: clipboardWriteText },
		});
	});

	afterEach(() => {
		cleanup();
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe('ExportSecretsModal clipboard auto-clear (X-e98c2a3a8f)', () => {
		it('schedules a 30-second clipboard clear on copy and cancels timers on unmount', async () => {
			vi.useFakeTimers();
			const { unmount } = render(ExportSecretsModal, {
				props: {
					open: true,
					secrets: [{ key: 'API_KEY', value: 'top-secret' }],
					projectName: 'my-app',
					environmentName: 'prod',
					onOpenChange: vi.fn(),
				},
			});

			const copyButton = screen.getByRole('button', { name: /Copy/i });
			await fireEvent.click(copyButton);
			expect(clipboardWriteText).toHaveBeenCalledWith('API_KEY=top-secret');

			// Advance 29.9s -> clipboard not yet cleared
			await vi.advanceTimersByTimeAsync(29_900);
			expect(clipboardWriteText).toHaveBeenCalledTimes(1);

			// Advance past 30s -> clipboard auto-cleared
			await vi.advanceTimersByTimeAsync(200);
			expect(clipboardWriteText).toHaveBeenLastCalledWith('');

			// Trigger another copy, let microtask schedule timers, then unmount -> 30s timer must be cancelled
			clipboardWriteText.mockClear();
			await fireEvent.click(copyButton);
			await Promise.resolve();
			expect(clipboardWriteText).toHaveBeenCalledTimes(1);
			unmount();
			await vi.advanceTimersByTimeAsync(35_000);
			// No post-unmount clipboard clear should fire after unmount
			expect(clipboardWriteText).toHaveBeenCalledTimes(1);
		});
	});

	describe('GlobalSearch async cancellation and key zeroing (F-cf96c486f0)', () => {
		it('cancels in-flight getPrivateKey on close, zeroes key bytes, and attaches no orphaned subscriptions', async () => {
			let resolveKey!: (key: Uint8Array) => void;
			const rawKey = new Uint8Array(32).fill(0xab);
			mockUiState.privateKeyResolver = () =>
				new Promise<Uint8Array>((resolve) => {
					resolveKey = resolve;
				});

			const { rerender, unmount } = render(GlobalSearch, {
				props: {
					open: true,
					onOpenChange: vi.fn(),
				},
			});

			// Close modal before getPrivateKey resolves
			await rerender({ open: false, onOpenChange: vi.fn() });
			resolveKey(rawKey);
			await Promise.resolve();
			await Promise.resolve();

			// Key bytes must be zeroed and no AllGiftWrapSecretsModel subscription created
			expect(rawKey.every((byte) => byte === 0)).toBe(true);
			expect(mockAllGiftWrapSecretsModel).not.toHaveBeenCalled();
			unmount();
		});
	});

	describe('Admin layout session teardown and cancellation (X-37e9c1c490, X-4ce164524d)', () => {
		it('clears secret and project stores on disconnect/account switch and guards async timers', () => {
			const layoutSource = readFileSync(
				resolve(process.cwd(), 'src/routes/admin/+layout.svelte'),
				'utf8',
			);
			expect(layoutSource).toContain('unsubscribeFromSecrets()');
			expect(layoutSource).toContain('resetSecretsStore()');
			expect(layoutSource).toContain('resetProjectsStore()');
			expect(layoutSource).toContain('clearManagedSyncTimer()');
			expect(layoutSource).toContain('sessionGeneration !== layoutSessionGeneration');
			expect(layoutSource).toContain('disabled={isRestoringAuth}');
			expect(layoutSource).toContain('if (lastPubkey !== null)');
		});
	});

	describe('Bunker quick-start documentation argv hygiene (F-a1d8aa0ad7)', () => {
		it('passes bunker key via NOSTR_SECRET_KEY instead of --sec argv and includes warning', () => {
			const docsSource = readFileSync(
				resolve(process.cwd(), 'src/routes/docs/auth/bunker/+page.svelte'),
				'utf8',
			);
			expect(docsSource).not.toContain('nak bunker --sec "$(cat ~/.redshift/bunker.key)"');
			expect(docsSource).toContain('export NOSTR_SECRET_KEY="$(cat ~/.redshift/bunker.key)"');
			expect(docsSource).toContain('/proc/&lt;pid&gt;/cmdline');
		});
	});

	describe('Public installer script hardening (F-fe4d94abd6, F-0da2036b70, X-e056cc4e9f, X-347a6cdc6f, X-049fc8b203)', () => {
		const installerPath = resolve(process.cwd(), 'static/install');

		it('uses private mktemp -d with umask 077, curl size/timeout bounds, and explicit refs/tags lookup', () => {
			const script = readFileSync(installerPath, 'utf8');
			expect(script).toContain('umask 077 && mktemp -d');
			expect(script).toContain('--max-filesize');
			expect(script).toContain('--connect-timeout 15');
			expect(script).toContain('--max-time 120');
			expect(script).toContain('repos/${REPO}/git/ref/tags/${VERSION}');
			expect(script).toContain('repos/${REPO}/git/tags/${REF_SHA}');
			expect(script).not.toContain('repos/${REPO}/commits/${VERSION}');
			expect(script).toContain('repos/${REPO}/releases/tags/${VERSION}');
		});

		function runInstallerWithStubs(options: {
			version: string;
			draft?: boolean;
			prerelease?: boolean;
			reportedVersion?: string;
			tagRefType?: 'tag' | 'commit';
		}) {
			const workDir = mkdtempSync(join(tmpdir(), 'redshift-install-test-'));
			const binDir = join(workDir, 'stubs');
			const installDir = join(workDir, 'install-bin');
			const payloadPath = join(workDir, 'fake-redshift');
			const checksumsPath = join(workDir, 'checksums.txt');

			try {
				execFileSync('mkdir', ['-p', binDir, installDir]);
				const reported = options.reportedVersion ?? options.version.replace(/^v/, '');
				const fakeBinary = `#!/bin/sh\necho "redshift ${reported}"\n`;
				writeFileSync(payloadPath, fakeBinary, { mode: 0o755 });
				const hash = createHash('sha256').update(fakeBinary).digest('hex');

				const archRaw = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
				const arch = archRaw === 'aarch64' || archRaw === 'arm64' ? 'arm64' : 'x64';
				const osRaw = execFileSync('uname', ['-s'], { encoding: 'utf8' }).trim();
				const osName = osRaw.startsWith('Darwin') ? 'darwin' : 'linux';
				const assetName = `redshift-${osName}-${arch}`;
				writeFileSync(checksumsPath, `${hash}  ${assetName}\n`);

				const draft = options.draft ?? false;
				const prerelease = options.prerelease ?? false;
				const tagRefType = options.tagRefType ?? 'tag';
				const tagSha = '1'.repeat(40);
				const commitSha = '2'.repeat(40);

				// Stub curl
				const curlStub = `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2;;
    http://*|https://*) url="$1"; shift;;
    --proto|--proto-redir|--connect-timeout|--max-time|--max-filesize) shift 2;;
    *) shift;;
  esac
done
case "$url" in
  */checksums.txt) cp "${checksumsPath}" "$out";;
  */releases/download/*) cp "${payloadPath}" "$out";;
  *) exit 1;;
esac
`;
				writeFileSync(join(binDir, 'curl'), curlStub);
				chmodSync(join(binDir, 'curl'), 0o755);

				// Stub gh
				const ghStub = `#!/bin/sh
if [ "$1" = "api" ]; then
  endpoint="$2"
  case "$endpoint" in
    repos/*/releases/tags/*)
      echo "${draft} ${prerelease}"
      exit 0
      ;;
    repos/*/git/ref/tags/*)
      if [ "${tagRefType}" = "tag" ]; then
        echo "tag ${tagSha}"
      else
        echo "commit ${commitSha}"
      fi
      exit 0
      ;;
    repos/*/git/tags/${tagSha})
      echo "commit ${commitSha}"
      exit 0
      ;;
    *)
      exit 1
      ;;
  esac
fi
if [ "$1" = "attestation" ] && [ "$2" = "verify" ]; then
  exit 0
fi
exit 1
`;
				writeFileSync(join(binDir, 'gh'), ghStub);
				chmodSync(join(binDir, 'gh'), 0o755);

				try {
					const stdout = execFileSync('sh', [installerPath], {
						env: {
							...process.env,
							PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
							REDSHIFT_INSTALL_DIR: installDir,
							REDSHIFT_VERSION: options.version,
						},
						encoding: 'utf8',
						stdio: ['ignore', 'pipe', 'pipe'],
					});
					return {
						exitCode: 0,
						output: stdout,
						installed: existsSync(join(installDir, 'redshift')),
					};
				} catch (err) {
					const e = err as { status?: number; stdout?: string; stderr?: string };
					return {
						exitCode: e.status ?? 1,
						output: `${e.stdout ?? ''}${e.stderr ?? ''}`,
						installed: existsSync(join(installDir, 'redshift')),
					};
				}
			} finally {
				rmSync(workDir, { recursive: true, force: true });
			}
		}

		it('installs verified annotated-tag release with matching --version output', () => {
			const res = runInstallerWithStubs({ version: 'v0.15.0', tagRefType: 'tag' });
			expect(res.exitCode).toBe(0);
			expect(res.installed).toBe(true);
		});

		it('fails closed on withdrawn prerelease when REDSHIFT_VERSION is set (X-049fc8b203)', () => {
			const res = runInstallerWithStubs({ version: 'v0.14.1', prerelease: true });
			expect(res.exitCode).not.toBe(0);
			expect(res.installed).toBe(false);
			expect(res.output).toContain('draft or prerelease');
		});

		it('fails closed on draft release when REDSHIFT_VERSION is set (X-049fc8b203)', () => {
			const res = runInstallerWithStubs({ version: 'v0.15.1', draft: true });
			expect(res.exitCode).not.toBe(0);
			expect(res.installed).toBe(false);
			expect(res.output).toContain('draft or prerelease');
		});

		it('fails closed when downloaded binary --version does not match expected version (X-e056cc4e9f)', () => {
			const res = runInstallerWithStubs({
				version: 'v0.15.0',
				reportedVersion: '0.14.0',
			});
			expect(res.exitCode).not.toBe(0);
			expect(res.installed).toBe(false);
			expect(res.output).toContain("expected '0.15.0'");
		});
	});
});
