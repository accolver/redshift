<script lang="ts">
import { Dialog, DialogContent } from '$lib/components/ui/dialog';
import { Search, Key, Folder, ArrowRight, LoaderCircle } from '@lucide/svelte';
import { getProjectsState } from '$lib/stores/projects.svelte';
import { getAuthState, getPrivateKey, getDecryptFn } from '$lib/stores/auth.svelte';
import { eventStore } from '$lib/stores/nostr.svelte';
import { AllGiftWrapSecretsModel, type Decryptor } from '$lib/models/gift-wrap-secrets';
import type { Project, Environment } from '$lib/types/nostr';
import { goto } from '$app/navigation';
import { fuzzyMatch, matchScore } from '$lib/utils/search';
import type { Subscription } from 'rxjs';

interface Props {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

let { open = $bindable(), onOpenChange }: Props = $props();

let searchQuery = $state('');
let isSearching = $state(false);
let selectedIndex = $state(0);

// Cache of secret key names (never plaintext values) scoped by owner pubkey
let secretsCache = $state<Map<string, string[]>>(new Map());
let cacheOwnerPubkey: string | null = null;
let loadGeneration = 0;

// Track active subscriptions and private key buffer for cleanup/zeroing
let activeSubscriptions: Subscription[] = [];
let activePrivateKey: Uint8Array | null = null;

const auth = $derived(getAuthState());
const projectsState = $derived(getProjectsState());

// Search results structure
interface SearchResult {
	type: 'secret' | 'project' | 'environment';
	project: Project;
	environment?: Environment;
	secretKey?: string;
	matchedText: string;
	subtitle?: string;
	score?: number;
}

function cleanupSearchResources() {
	loadGeneration += 1;
	for (const sub of activeSubscriptions) {
		sub.unsubscribe();
	}
	activeSubscriptions = [];
	if (activePrivateKey) {
		activePrivateKey.fill(0);
		activePrivateKey = null;
	}
	secretsCache = new Map();
	cacheOwnerPubkey = null;
	isSearching = false;
}

// Load secret keys for all environments when search opens
$effect(() => {
	const isOpen = open;
	const isConnected = auth.isConnected;
	const pubkey = auth.pubkey;

	if (isOpen && isConnected && pubkey) {
		if (cacheOwnerPubkey !== pubkey) {
			secretsCache = new Map();
			cacheOwnerPubkey = pubkey;
		}
		const generation = ++loadGeneration;
		void loadAllSecrets(pubkey, generation);
	} else {
		cleanupSearchResources();
	}

	// Cleanup when dialog closes, auth changes, or component unmounts
	return () => {
		cleanupSearchResources();
	};
});

async function loadAllSecrets(expectedPubkey: string, generation: number) {
	let privateKey: Uint8Array | null = null;
	let keepKeyActive = false;

	try {
		// Get decryption capabilities
		privateKey = await getPrivateKey();
		const currentAuth = getAuthState();
		if (
			generation !== loadGeneration ||
			!open ||
			!currentAuth.isConnected ||
			currentAuth.pubkey !== expectedPubkey
		) {
			return;
		}

		const decryptFn = getDecryptFn();

		// Build the decryptor
		let decryptor: Decryptor | null = null;
		if (privateKey) {
			decryptor = { type: 'privateKey', key: privateKey };
		} else if (decryptFn) {
			decryptor = { type: 'decryptFn', expectedAuthor: expectedPubkey, fn: decryptFn };
		}

		if (!decryptor) {
			// No encryption available, can't decrypt secrets
			secretsCache = new Map();
			isSearching = false;
			return;
		}

		isSearching = true;

		// Clean up previous subscriptions and zero any prior key buffer
		for (const sub of activeSubscriptions) {
			sub.unsubscribe();
		}
		activeSubscriptions = [];
		if (activePrivateKey && activePrivateKey !== privateKey) {
			activePrivateKey.fill(0);
			activePrivateKey = null;
		}

		const newCache = new Map<string, string[]>();
		let pendingProjects = projectsState.projects.length;

		if (pendingProjects === 0) {
			secretsCache = new Map();
			isSearching = false;
			return;
		}

		if (privateKey) {
			activePrivateKey = privateKey;
			keepKeyActive = true;
		}

		// Subscribe to secrets for each project
		for (const project of projectsState.projects) {
			const envSlugs = project.environments.map((e) => e.slug);

			if (envSlugs.length === 0) {
				pendingProjects--;
				if (pendingProjects === 0) {
					if (generation === loadGeneration && open && getAuthState().pubkey === expectedPubkey) {
						secretsCache = newCache;
					}
					isSearching = false;
				}
				continue;
			}

			const subscription = AllGiftWrapSecretsModel(
				eventStore,
				decryptor,
				project.slug,
				envSlugs,
			).subscribe({
				next: (envMap) => {
					if (
						generation !== loadGeneration ||
						!open ||
						!getAuthState().isConnected ||
						getAuthState().pubkey !== expectedPubkey
					) {
						return;
					}
					// Store only secret key names (never plaintext values), scoped by owner pubkey
					for (const [envSlug, secrets] of envMap) {
						const cacheKey = `${expectedPubkey}:${project.slug}/${envSlug}`;
						newCache.set(
							cacheKey,
							secrets.map((secret) => secret.key),
						);
					}

					pendingProjects--;
					if (pendingProjects <= 0) {
						secretsCache = new Map(newCache);
						isSearching = false;
					}
				},
				error: () => {
					if (generation !== loadGeneration) return;
					pendingProjects--;
					if (pendingProjects <= 0) {
						secretsCache = new Map(newCache);
						isSearching = false;
					}
				},
			});

			activeSubscriptions.push(subscription);
		}
	} finally {
		if (!keepKeyActive && privateKey) {
			privateKey.fill(0);
		}
	}
}

// Filter results based on search query
const searchResults = $derived(() => {
	if (!searchQuery.trim()) return [];

	const query = searchQuery.toLowerCase();
	const results: SearchResult[] = [];

	// Search projects
	for (const project of projectsState.projects) {
		if (fuzzyMatch(project.displayName, query) || fuzzyMatch(project.slug, query)) {
			results.push({
				type: 'project',
				project,
				matchedText: project.displayName,
				subtitle: 'Project',
				score: Math.max(matchScore(project.displayName, query), matchScore(project.slug, query)),
			});
		}

		// Search environment names
		for (const env of project.environments) {
			if (fuzzyMatch(env.name, query) || fuzzyMatch(env.slug, query)) {
				results.push({
					type: 'environment',
					project,
					environment: env,
					matchedText: env.name,
					subtitle: project.displayName,
					score: Math.max(matchScore(env.name, query), matchScore(env.slug, query)),
				});
			}

			// Search secret keys in this environment (scoped by authenticated owner pubkey)
			const ownerPubkey = auth.pubkey;
			const cacheKey = ownerPubkey ? `${ownerPubkey}:${project.slug}/${env.slug}` : '';
			const secretKeys = cacheKey ? (secretsCache.get(cacheKey) ?? []) : [];

			for (const secretKey of secretKeys) {
				if (fuzzyMatch(secretKey, query)) {
					results.push({
						type: 'secret',
						project,
						environment: env,
						secretKey,
						matchedText: secretKey,
						subtitle: `${project.displayName} / ${env.name}`,
						score: matchScore(secretKey, query),
					});
				}
			}
		}
	}

	// Sort: by score (higher first), then by type (secrets, projects, environments)
	results.sort((a, b) => {
		// First sort by score (higher is better)
		const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
		if (scoreDiff !== 0) return scoreDiff;

		// Then prioritize secrets over projects/environments
		const typeOrder = { secret: 0, project: 1, environment: 2 };
		return typeOrder[a.type] - typeOrder[b.type];
	});

	return results.slice(0, 12); // Limit results
});

// Reset selected index when results change
$effect(() => {
	// Access searchResults to create dependency
	const _ = searchResults();
	selectedIndex = 0;
});

function handleSelect(result: SearchResult) {
	// Close dialog and clear search first
	searchQuery = '';
	onOpenChange(false);

	// Then navigate after a microtask to ensure dialog closes cleanly
	setTimeout(() => {
		if (result.type === 'secret' && result.environment && result.secretKey) {
			// Navigate to project/environment with highlight param
			goto(
				`/admin/projects/${result.project.slug}/${result.environment.slug}?highlight=${encodeURIComponent(result.secretKey)}`,
			);
		} else if (result.type === 'environment' && result.environment) {
			goto(`/admin/projects/${result.project.slug}/${result.environment.slug}`);
		} else {
			goto(`/admin/projects/${result.project.slug}`);
		}
	}, 0);
}

function handleKeydown(e: KeyboardEvent) {
	const results = searchResults();

	switch (e.key) {
		case 'Escape':
			onOpenChange(false);
			break;
		case 'ArrowDown':
			e.preventDefault();
			if (results.length > 0) {
				selectedIndex = (selectedIndex + 1) % results.length;
			}
			break;
		case 'ArrowUp':
			e.preventDefault();
			if (results.length > 0) {
				selectedIndex = (selectedIndex - 1 + results.length) % results.length;
			}
			break;
		case 'Enter':
			e.preventDefault();
			if (results.length > 0 && selectedIndex >= 0 && selectedIndex < results.length) {
				handleSelect(results[selectedIndex]);
			}
			break;
	}
}
</script>

<Dialog bind:open onOpenChange={(v) => { onOpenChange(v); if (!v) searchQuery = ''; }}>
	<DialogContent class="gap-0 p-0 sm:max-w-lg">
		<!-- Search Input -->
		<div class="flex items-center border-b border-border px-3">
			<Search class="size-4 text-muted-foreground" />
			<input
				type="text"
				placeholder="Search projects, environments, or secrets..."
				class="flex-1 bg-transparent px-3 py-4 text-sm outline-none placeholder:text-muted-foreground"
				bind:value={searchQuery}
				onkeydown={handleKeydown}
			/>
			{#if isSearching}
				<LoaderCircle class="size-4 animate-spin text-muted-foreground" />
			{/if}
		</div>

		<!-- Results -->
		<div class="max-h-80 overflow-y-auto">
			{#if searchQuery.trim() && searchResults().length === 0}
				<div class="px-4 py-8 text-center text-sm text-muted-foreground">
					{#if isSearching}
						Searching...
					{:else}
						No results found for "{searchQuery}"
					{/if}
				</div>
			{:else if searchResults().length > 0}
				<div class="p-2">
					{#each searchResults() as result, index}
						<button
							type="button"
							class="flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted {index === selectedIndex ? 'bg-muted' : ''}"
							onclick={() => handleSelect(result)}
							onmouseenter={() => (selectedIndex = index)}
						>
							<div class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
								{#if result.type === 'secret'}
									<Key class="size-4 text-tokyo-orange" />
								{:else if result.type === 'environment'}
									<Folder class="size-4 text-tokyo-cyan" />
								{:else}
									<Folder class="size-4 text-muted-foreground" />
								{/if}
							</div>
							<div class="flex-1 min-w-0">
								<p class="truncate text-sm font-medium {result.type === 'secret' ? 'font-mono' : ''}">{result.matchedText}</p>
								<p class="truncate text-xs text-muted-foreground">{result.subtitle}</p>
							</div>
							<ArrowRight class="size-4 shrink-0 text-muted-foreground" />
						</button>
					{/each}
				</div>
			{:else if !searchQuery.trim()}
				<div class="p-4">
					<p class="mb-3 text-xs font-medium text-muted-foreground">RECENT PROJECTS</p>
					{#if projectsState.projects.length === 0}
						<p class="text-sm text-muted-foreground">No projects yet</p>
					{:else}
					{#each projectsState.projects.slice(0, 5) as project}
						<button
							type="button"
							class="flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted"
							onclick={() => handleSelect({ type: 'project', project, matchedText: project.displayName, subtitle: 'Project' })}
						>
							<Folder class="size-4 text-muted-foreground" />
							<span class="text-sm">{project.displayName}</span>
						</button>
					{/each}
					{/if}
				</div>
			{/if}
		</div>

		<!-- Footer -->
		<div class="flex items-center justify-between border-t border-border px-4 py-2 text-xs text-muted-foreground">
			<div class="flex items-center gap-4">
				<span><kbd class="rounded border border-border bg-muted px-1.5 py-0.5">↑↓</kbd> Navigate</span>
				<span><kbd class="rounded border border-border bg-muted px-1.5 py-0.5">↵</kbd> Select</span>
			</div>
			<span><kbd class="rounded border border-border bg-muted px-1.5 py-0.5">Esc</kbd> Close</span>
		</div>
	</DialogContent>
</Dialog>
