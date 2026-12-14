<script lang="ts">
import { goto } from '$app/navigation';
import { page } from '$app/state';
import {
	ArrowDownAZ,
	ArrowUpAZ,
	ArrowUpDown,
	Check,
	ChevronDown,
	Circle,
	CircleCheck,
	CircleDot,
	Clipboard,
	Clock,
	Download,
	Ellipsis,
	Eye,
	EyeOff,
	GitBranch,
	LoaderCircle,
	Plus,
	Search,
	Trash2,
	TriangleAlert,
	Upload,
} from '@lucide/svelte';
import { untrack } from 'svelte';
import { flip } from 'svelte/animate';
import { fade, slide } from 'svelte/transition';
import { Motion } from 'svelte-motion';

import AddEnvironmentModal from '$lib/components/AddEnvironmentModal.svelte';
import CreateProjectModal from '$lib/components/CreateProjectModal.svelte';
import ExportSecretsModal from '$lib/components/ExportSecretsModal.svelte';
import ImportSecretsModal from '$lib/components/ImportSecretsModal.svelte';
import MultiEnvSaveModal from '$lib/components/MultiEnvSaveModal.svelte';
import SecretHistoryPanel from '$lib/components/SecretHistoryPanel.svelte';
import { Button } from '$lib/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '$lib/components/ui/dialog';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '$lib/components/ui/dropdown-menu';
import { Input } from '$lib/components/ui/input';
import { normalizeSecretKey, validateSecretKey, validateSecretValue } from '$lib/crypto';
import { getAuthState, isAuthRestorationAttempted, supportsEncryption } from '$lib/stores/auth.svelte';
import { deleteEnvironment, deleteProject, getProjectsState } from '$lib/stores/projects.svelte';
import {
	clearSaveError,
	deleteSecret,
	getMissingSecretsState,
	getSecretsState,
	setSecret,
	setSecretToMultipleEnvs,
	subscribeToSecrets,
	unsubscribeFromSecrets,
} from '$lib/stores/secrets.svelte';
import type { Environment, Secret } from '$lib/types/nostr';
import { fuzzyMatch } from '$lib/utils/search';

// Get project slug and environment from route params
const projectSlug = $derived(page.params.slug);
const envSlug = $derived(page.params.env);

// Reactive state
const projectsState = $derived(getProjectsState());
const secretsState = $derived(getSecretsState());
const missingSecretsState = $derived(getMissingSecretsState());

// Find the current project by slug
const project = $derived(projectsState.projects.find((p) => p.slug === projectSlug));

// Find the selected environment from URL param
const selectedEnv = $derived(
	project?.environments.find((e) => e.slug === envSlug) ?? project?.environments[0],
);

// Redirect to valid environment if URL env doesn't exist
$effect(() => {
	if (project && project.environments.length > 0) {
		const envExists = project.environments.some((e) => e.slug === envSlug);
		if (!envExists) {
			// Redirect to first environment
			const firstEnv = project.environments[0];
			goto(`/admin/projects/${projectSlug}/${firstEnv.slug}`, { replaceState: true });
		}
	}
});

// UI State
let searchQuery = $state('');
let showAddEnvModal = $state(false);
let showCreateProjectModal = $state(false);
let showExportModal = $state(false);
let showImportModal = $state(false);
let showMultiEnvSaveModal = $state(false);
let showDeleteProjectDialog = $state(false);
let showDeleteEnvDialog = $state(false);
let isDeleting = $state(false);
let isAddingSecret = $state(false);
let newSecretKey = $state('');
let newSecretValue = $state('');
let showAddSecretRow = $state(false);

// Track which missing secret is being edited inline
let editingMissingKey = $state<string | null>(null);
let missingSecretValue = $state('');

// Pending secret for multi-env save (single secret mode)
let pendingSecretKey = $state('');
let pendingSecretValue = $state('');

// Pending secrets for multi-env save (global save mode)
let pendingSecrets = $state<{ key: string; value: string }[]>([]);
let isGlobalSaveMode = $state(false);

// Sorting state
type SortOption = 'asc' | 'desc' | 'newest' | 'oldest';
let sortBy = $state<SortOption>('asc');

// Visibility toggle for secrets
let visibleSecrets = $state<Set<string>>(new Set());
let showAllSecrets = $state(false);

// Track edited secrets (originalKey -> { key: string, value: string })
let editedSecrets = $state<Map<string, { key: string; value: string }>>(new Map());

// Track saving state per secret
let savingSecrets = $state<Set<string>>(new Set());

// Track recently saved secrets (for showing success state)
let savedSecrets = $state<Set<string>>(new Set());

// Track copied secret for toast feedback
let copiedKey = $state<string | null>(null);

// Track highlighted secret from search navigation
let highlightedKey = $state<string | null>(null);

// Reference to the new secret key input for autofocus
let newSecretKeyInput = $state<HTMLInputElement | null>(null);

// Read highlight from URL query param and clear after a delay
// Track if we've already processed a highlight to avoid re-triggering
let lastProcessedHighlight = $state<string | null>(null);

$effect(() => {
	const highlight = page.url.searchParams.get('highlight');
	// Also depend on secrets so we re-run when they load
	const hasSecrets = secretsState.secrets.length > 0;

	if (highlight && hasSecrets && highlight !== lastProcessedHighlight) {
		lastProcessedHighlight = highlight;
		// Delay setting highlight to allow entry animations to complete (fade: 200ms + 50ms delay, flip: 300ms)
		setTimeout(() => {
			highlightedKey = highlight;
			// Scroll to the highlighted element
			const element = document.querySelector(`[data-secret-key="${highlight}"]`);
			if (element) {
				element.scrollIntoView({ behavior: 'smooth', block: 'center' });
			}
			// Auto-clear highlight after 3 seconds
			setTimeout(() => {
				highlightedKey = null;
			}, 3000);
		}, 350);
	}
});

// Autofocus the new secret key input when the add row appears
$effect(() => {
	if (showAddSecretRow && newSecretKeyInput) {
		newSecretKeyInput.focus();
	}
});

// Check if a secret has been modified
function isSecretModified(originalKey: string): boolean {
	const edited = editedSecrets.get(originalKey);
	if (!edited) return false;
	const original = secretsState.secrets.find((s) => s.key === originalKey);
	if (!original) return false;
	return edited.key !== original.key || edited.value !== original.value;
}

// Get the current edited value for a secret (or original if not edited)
function getEditedSecret(originalKey: string): { key: string; value: string } {
	const edited = editedSecrets.get(originalKey);
	if (edited) return edited;
	const original = secretsState.secrets.find((s) => s.key === originalKey);
	return original ? { key: original.key, value: original.value } : { key: '', value: '' };
}

// Update edited secret key
function updateSecretKey(originalKey: string, newKey: string) {
	const current = getEditedSecret(originalKey);
	editedSecrets.set(originalKey, { ...current, key: newKey });
	editedSecrets = new Map(editedSecrets);
}

// Update edited secret value
function updateSecretValue(originalKey: string, newValue: string) {
	const current = getEditedSecret(originalKey);
	editedSecrets.set(originalKey, { ...current, value: newValue });
	editedSecrets = new Map(editedSecrets);
}

// Check if there are any unsaved changes (including pending new secret)
const hasUnsavedChanges = $derived.by(() => {
	// Check if there's a pending new secret
	if (showAddSecretRow && newSecretKey.trim()) return true;
	// Check edited secrets
	for (const [originalKey] of editedSecrets) {
		if (isSecretModified(originalKey)) return true;
	}
	return false;
});

// Save all changes - batch update all secrets at once (including new secret row)
async function saveAllChanges() {
	const toSave = Array.from(editedSecrets.entries()).filter(([key]) => isSecretModified(key));
	const hasNewSecret = showAddSecretRow && newSecretKey.trim();

	if (toSave.length === 0 && !hasNewSecret) return;

	// Check if encryption is supported
	if (!supportsEncryption()) {
		console.error('NIP-59 encryption requires nsec authentication');
		return;
	}

	// If project has multiple environments, show the multi-env save modal
	if (project && project.environments.length > 1) {
		// Collect all secrets that need to be saved
		const secretsToSave: { key: string; value: string }[] = [];

		for (const [, edited] of toSave) {
			secretsToSave.push({ key: edited.key, value: edited.value });
		}

		if (hasNewSecret) {
			secretsToSave.push({ key: newSecretKey.trim().toUpperCase(), value: newSecretValue });
		}

		pendingSecrets = secretsToSave;
		isGlobalSaveMode = true;
		showMultiEnvSaveModal = true;
		return;
	}

	// Track the new keys for saved state (in case key was renamed)
	const savedKeyMap = new Map<string, string>(); // originalKey -> newKey

	// Mark all as saving (use the NEW key for tracking since that's what we'll display)
	for (const [originalKey, edited] of toSave) {
		savingSecrets.add(edited.key);
		savedKeyMap.set(originalKey, edited.key);
	}
	savingSecrets = new Set(savingSecrets);

	try {
		// Save each secret using the store (which handles Gift Wrap encryption)
		for (const [originalKey, edited] of toSave) {
			// If key changed, delete old and add new
			if (edited.key !== originalKey) {
				await deleteSecret(originalKey);
			}
			await setSecret(edited.key, edited.value);
		}

		// Add new secret if present
		if (hasNewSecret) {
			const trimmedKey = newSecretKey.trim().toUpperCase();
			await setSecret(trimmedKey, newSecretValue);
			savingSecrets.add(trimmedKey);
			savedKeyMap.set('__new__', trimmedKey);
		}

		// Mark all as saved (use the new keys)
		for (const [originalKey, newKey] of savedKeyMap) {
			savingSecrets.delete(newKey);
			savedSecrets.add(newKey);
			if (originalKey !== '__new__') {
				editedSecrets.delete(originalKey);
			}
		}
		savingSecrets = new Set(savingSecrets);
		savedSecrets = new Set(savedSecrets);
		editedSecrets = new Map(editedSecrets);

		// Clear new secret row if it was saved
		if (hasNewSecret) {
			newSecretKey = '';
			newSecretValue = '';
			showAddSecretRow = false;
		}

		// Clear saved status after 2 seconds
		const keysToClean = Array.from(savedKeyMap.values());
		setTimeout(() => {
			for (const key of keysToClean) {
				savedSecrets.delete(key);
			}
			savedSecrets = new Set(savedSecrets);
		}, 2000);
	} catch (err) {
		console.error('Failed to save secrets:', err);
		// Clear saving state on error
		for (const [, newKey] of savedKeyMap) {
			savingSecrets.delete(newKey);
		}
		savingSecrets = new Set(savingSecrets);
	}
}

// Get the status of a secret: 'default' | 'dirty' | 'saving' | 'saved'
function getSecretStatus(originalKey: string): 'default' | 'dirty' | 'saving' | 'saved' {
	const edited = getEditedSecret(originalKey);
	const currentKey = edited.key || originalKey;

	// Check both original and current key for saving/saved states
	if (savingSecrets.has(originalKey) || savingSecrets.has(currentKey)) return 'saving';
	if (savedSecrets.has(originalKey) || savedSecrets.has(currentKey)) return 'saved';
	if (isSecretModified(originalKey)) return 'dirty';
	return 'default';
}

// Filtered and sorted secrets
const filteredSecrets = $derived.by(() => {
	let secrets = secretsState.secrets.filter((s) => fuzzyMatch(s.key, searchQuery));

	// Sort secrets
	switch (sortBy) {
		case 'asc':
			secrets = [...secrets].sort((a, b) => a.key.localeCompare(b.key));
			break;
		case 'desc':
			secrets = [...secrets].sort((a, b) => b.key.localeCompare(a.key));
			break;
		case 'newest':
			// For now, reverse order (newest first) - would need timestamp in real impl
			secrets = [...secrets].reverse();
			break;
		case 'oldest':
			// Keep original order (oldest first)
			break;
	}

	return secrets;
});

// Subscribe to secrets when environment changes
// Track project.slug and selectedEnv.slug specifically to avoid loops from object reference changes
$effect(() => {
	const currentProjectSlug = project?.slug;
	const currentEnvSlug = selectedEnv?.slug;

	if (currentProjectSlug && currentEnvSlug) {
		// Use untrack to read environments without creating dependency on array changes
		const allEnvSlugs = untrack(() => project?.environments.map((e) => e.slug) ?? []);
		// subscribeToSecrets is async but effect can't await - it handles errors internally
		subscribeToSecrets(currentProjectSlug, currentEnvSlug, allEnvSlugs);
	}
});

// Cleanup when the subscribed environment changes or the route unmounts.
$effect(() => {
	const currentProjectSlug = project?.slug;
	const currentEnvSlug = selectedEnv?.slug;

	if (!currentProjectSlug || !currentEnvSlug) return;

	return () => {
		unsubscribeFromSecrets();
	};
});

function toggleVisibility(key: string) {
	if (visibleSecrets.has(key)) {
		visibleSecrets.delete(key);
		visibleSecrets = new Set(visibleSecrets);
	} else {
		visibleSecrets.add(key);
		visibleSecrets = new Set(visibleSecrets);
	}
}

function toggleAllVisibility() {
	if (showAllSecrets) {
		visibleSecrets = new Set();
		showAllSecrets = false;
	} else {
		visibleSecrets = new Set(secretsState.secrets.map((s) => s.key));
		showAllSecrets = true;
	}
}

// Transform key input to uppercase and underscores only
function transformSecretKey(value: string): string {
	return value
		.toUpperCase()
		.replace(/[^A-Z0-9_]/g, (char) => {
			if (char === ' ' || char === '-') return '_';
			return '';
		})
		.replace(/_+/g, '_'); // Replace multiple underscores with single
}

function handleKeyInput(e: Event) {
	const input = e.target as HTMLInputElement;
	const cursorPos = input.selectionStart ?? 0;
	const oldLength = input.value.length;
	newSecretKey = transformSecretKey(input.value);
	// Adjust cursor position after transformation
	const newLength = newSecretKey.length;
	const diff = newLength - oldLength;
	requestAnimationFrame(() => {
		input.setSelectionRange(cursorPos + diff, cursorPos + diff);
	});
}

async function handleAddSecret() {
	if (!newSecretKey.trim()) return;

	// If project has multiple environments, show the multi-env save modal
	if (project && project.environments.length > 1) {
		pendingSecretKey = newSecretKey.trim().toUpperCase();
		pendingSecretValue = newSecretValue;
		showMultiEnvSaveModal = true;
		return;
	}

	// Single environment, save directly
	const keyToSave = newSecretKey.trim().toUpperCase();
	const valueToSave = newSecretValue;

	// Hide the add row immediately and mark the key as saving
	showAddSecretRow = false;
	newSecretKey = '';
	newSecretValue = '';
	savingSecrets.add(keyToSave);
	savingSecrets = new Set(savingSecrets);

	try {
		await setSecret(keyToSave, valueToSave);
		// Mark as saved for visual feedback
		savingSecrets.delete(keyToSave);
		savedSecrets.add(keyToSave);
		savingSecrets = new Set(savingSecrets);
		savedSecrets = new Set(savedSecrets);

		// Clear saved status after 2 seconds
		setTimeout(() => {
			savedSecrets.delete(keyToSave);
			savedSecrets = new Set(savedSecrets);
		}, 2000);
	} catch (err) {
		console.error('Failed to add secret:', err);
		savingSecrets.delete(keyToSave);
		savingSecrets = new Set(savingSecrets);
		// Re-show the add row with the values on error
		showAddSecretRow = true;
		newSecretKey = keyToSave;
		newSecretValue = valueToSave;
	}
}

async function handleMultiEnvSave(envSlugs: string[]) {
	if (!project) return;

	isAddingSecret = true;
	try {
		if (isGlobalSaveMode) {
			// Global save mode: save all pending secrets to selected environments
			for (const secret of pendingSecrets) {
				await setSecretToMultipleEnvs(project.slug, secret.key, secret.value, envSlugs);
			}

			// Clear editing state for saved secrets
			for (const [originalKey] of editedSecrets) {
				if (isSecretModified(originalKey)) {
					editedSecrets.delete(originalKey);
				}
			}
			editedSecrets = new Map(editedSecrets);

			// Clear new secret row if it was included
			if (showAddSecretRow && newSecretKey.trim()) {
				newSecretKey = '';
				newSecretValue = '';
				showAddSecretRow = false;
			}

			pendingSecrets = [];
			isGlobalSaveMode = false;
		} else {
			// Single secret mode (inline save)
			await setSecretToMultipleEnvs(project.slug, pendingSecretKey, pendingSecretValue, envSlugs);
			newSecretKey = '';
			newSecretValue = '';
			showAddSecretRow = false;
			editingMissingKey = null;
			missingSecretValue = '';
			pendingSecretKey = '';
			pendingSecretValue = '';
		}
	} catch (err) {
		console.error('Failed to save secret:', err);
		throw err; // Re-throw so the modal can show the error
	} finally {
		isAddingSecret = false;
	}
}

async function handleDeleteSecret(key: string) {
	if (!confirm(`Delete secret "${key}"?`)) return;

	try {
		await deleteSecret(key);
	} catch (err) {
		console.error('Failed to delete secret:', err);
	}
}

function copyToClipboard(key: string, value: string) {
	navigator.clipboard.writeText(value);
	copiedKey = key;
	// Auto-clear clipboard after 30 seconds for security
	setTimeout(() => {
		navigator.clipboard.writeText('').catch(() => {});
	}, 30000);
	setTimeout(() => {
		copiedKey = null;
	}, 2000);
}

// Navigate to a different environment via URL
function selectEnvironment(env: Environment) {
	goto(`/admin/projects/${projectSlug}/${env.slug}`);
}

// Add a missing secret inline
function handleAddMissingSecret(key: string) {
	editingMissingKey = key;
	missingSecretValue = '';
	// Focus the value input after render
	setTimeout(() => {
		const input = document.querySelector(`[data-missing-input="${key}"]`) as HTMLInputElement;
		if (input) {
			input.focus();
		}
	}, 50);
}

// Save the missing secret
async function handleSaveMissingSecret() {
	if (!editingMissingKey) return;

	// If project has multiple environments, show the multi-env save modal
	if (project && project.environments.length > 1) {
		pendingSecretKey = editingMissingKey;
		pendingSecretValue = missingSecretValue;
		showMultiEnvSaveModal = true;
		return;
	}

	// Single environment, save directly
	isAddingSecret = true;
	try {
		await setSecret(editingMissingKey, missingSecretValue);
		editingMissingKey = null;
		missingSecretValue = '';
	} catch (err) {
		console.error('Failed to add secret:', err);
	} finally {
		isAddingSecret = false;
	}
}

// Cancel editing missing secret
function handleCancelMissingSecret() {
	editingMissingKey = null;
	missingSecretValue = '';
}

// Handle keydown for missing secret input
function handleMissingKeydown(e: KeyboardEvent) {
	if (e.key === 'Enter') {
		handleSaveMissingSecret();
	} else if (e.key === 'Escape') {
		handleCancelMissingSecret();
	}
}

function handleEnvironmentCreated(env: Environment) {
	// Navigate to new environment
	goto(`/admin/projects/${projectSlug}/${env.slug}`);
}

function handleKeydown(e: KeyboardEvent) {
	if (e.key === 'Enter' && newSecretKey.trim()) {
		handleAddSecret();
	} else if (e.key === 'Escape') {
		showAddSecretRow = false;
		newSecretKey = '';
		newSecretValue = '';
	}
}

async function handleImportSecrets(importedSecrets: Secret[], mode: 'merge' | 'replace') {
	const auth = getAuthState();
	if (!auth.isConnected || !auth.pubkey) {
		console.error('Must be connected to import secrets');
		return;
	}

	if (!supportsEncryption()) {
		console.error('NIP-59 encryption requires nsec authentication');
		return;
	}

	// Validate every imported secret key and value up front before modifying or replacing secrets.
	const validatedSecrets: Secret[] = [];
	for (const secret of importedSecrets) {
		const normalizedKey = normalizeSecretKey(secret.key);
		const keyCheck = validateSecretKey(normalizedKey);
		if (!keyCheck.valid) {
			console.error(`Rejected invalid imported secret key "${secret.key}":`, keyCheck.error);
			return;
		}
		const valueCheck = validateSecretValue(secret.value);
		if (!valueCheck.valid) {
			console.error(`Rejected invalid imported secret value for "${normalizedKey}":`, valueCheck.error);
			return;
		}
		validatedSecrets.push({ key: normalizedKey, value: secret.value });
	}

	try {
		if (mode === 'replace') {
			// Delete existing secrets that aren't in the import
			const importedKeys = new Set(validatedSecrets.map((s) => s.key));
			for (const existing of secretsState.secrets) {
				if (!importedKeys.has(existing.key)) {
					await deleteSecret(existing.key);
				}
			}
		}

		// Add/update all validated imported secrets
		for (const secret of validatedSecrets) {
			await setSecret(secret.key, secret.value);
		}
	} catch (err) {
		console.error('Failed to import secrets:', err);
	}
}

async function handleDeleteProject() {
	if (!project) return;

	isDeleting = true;
	try {
		await deleteProject(project.id);
		showDeleteProjectDialog = false;
		goto('/admin');
	} catch (err) {
		console.error('Failed to delete project:', err);
	} finally {
		isDeleting = false;
	}
}

async function handleDeleteEnvironment() {
	if (!project || !selectedEnv) return;

	isDeleting = true;
	try {
		await deleteEnvironment(project.id, selectedEnv.slug);
		showDeleteEnvDialog = false;
		// Navigate to first remaining environment
		const remainingEnvs = project.environments.filter((e) => e.slug !== selectedEnv.slug);
		if (remainingEnvs.length > 0) {
			goto(`/admin/projects/${projectSlug}/${remainingEnvs[0].slug}`);
		}
	} catch (err) {
		console.error('Failed to delete environment:', err);
		alert(err instanceof Error ? err.message : 'Failed to delete environment');
	} finally {
		isDeleting = false;
	}
}
</script>

<svelte:head>
	<title>{project?.displayName ?? 'Project'} / {selectedEnv?.name ?? 'Environment'} - Redshift Admin</title>
</svelte:head>

<div class="flex min-h-[calc(100vh-3.5rem)] flex-col">
	{#if !project}
		<!-- Loading or not found -->
		<div class="flex flex-1 items-center justify-center">
			{#if !isAuthRestorationAttempted() || projectsState.isLoading}
				<!-- Still restoring auth or loading projects -->
				<LoaderCircle class="size-8 animate-spin text-muted-foreground" />
			{:else}
				<p class="text-muted-foreground">Project not found</p>
			{/if}
		</div>
	{:else}
		<!-- Breadcrumb Header -->
		<Motion
			initial={{ opacity: 0, y: -10 }}
			animate={{ opacity: 1, y: 0 }}
			transition={{ duration: 0.25 }}
			let:motion
		>
		<div use:motion class="border-b border-border bg-card/50">
			<div class="mx-auto flex h-14 max-w-6xl items-center justify-between px-3 sm:px-6">
				<div class="flex min-w-0 flex-1 items-center gap-1 sm:gap-2">
					<!-- Project Dropdown -->
					<DropdownMenu>
						<DropdownMenuTrigger>
							{#snippet child({ props })}
								<button {...props} class="flex min-w-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-base font-semibold transition-colors hover:bg-muted sm:gap-2 sm:px-2 sm:text-lg">
									<span class="truncate">{project.displayName}</span>
									<span class="hidden text-xs font-normal text-muted-foreground sm:inline">({project.slug})</span>
									<ChevronDown class="size-4 shrink-0 text-muted-foreground" />
								</button>
							{/snippet}
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start" class="w-56">
							{#each projectsState.projects as p (p.id)}
								<DropdownMenuItem onclick={() => goto(`/admin/projects/${p.slug}`)}>
									{p.displayName}
									<span class="ml-auto text-xs text-muted-foreground">{p.slug}</span>
								</DropdownMenuItem>
							{/each}
							<DropdownMenuSeparator />
							<DropdownMenuItem onclick={() => (showCreateProjectModal = true)}>
								<Plus class="mr-2 size-4" />
								New Project
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>

					<span class="shrink-0 text-muted-foreground">/</span>

					<!-- Environment Dropdown -->
					<DropdownMenu>
						<DropdownMenuTrigger>
							{#snippet child({ props })}
								<button {...props} class="flex min-w-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-base font-semibold transition-colors hover:bg-muted sm:gap-2 sm:px-2 sm:text-lg">
									<GitBranch class="size-4 shrink-0" />
									<span class="truncate">{selectedEnv?.name ?? 'Select Environment'}</span>
									<ChevronDown class="size-4 shrink-0 text-muted-foreground" />
								</button>
							{/snippet}
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start" class="w-56">
							{#each project.environments as env (env.id)}
								<DropdownMenuItem onclick={() => selectEnvironment(env)}>
									<GitBranch class="mr-2 size-4" />
									{env.name}
									<span class="ml-auto text-xs text-muted-foreground">{env.slug}</span>
								</DropdownMenuItem>
							{/each}
							<DropdownMenuSeparator />
							<DropdownMenuItem onclick={() => (showAddEnvModal = true)}>
								<Plus class="mr-2 size-4" />
								Add Environment
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>

				<div class="flex shrink-0 items-center gap-2">
					<SecretHistoryPanel />
					<Button 
						variant={hasUnsavedChanges ? "default" : "outline"} 
						size="sm"
						disabled={!hasUnsavedChanges}
						onclick={saveAllChanges}
					>
						Save
					</Button>
					<DropdownMenu>
						<DropdownMenuTrigger>
							{#snippet child({ props })}
								<button {...props} class="flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-muted">
									<Ellipsis class="size-4" />
								</button>
							{/snippet}
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							<DropdownMenuItem onclick={() => (showExportModal = true)}>
								<Download class="mr-2 size-4" />
								Export
							</DropdownMenuItem>
							<DropdownMenuItem onclick={() => (showImportModal = true)}>
								<Upload class="mr-2 size-4" />
								Import
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								class="text-destructive"
								onclick={() => (showDeleteEnvDialog = true)}
								disabled={project.environments.length <= 1}
							>
								<Trash2 class="mr-2 size-4" />
								Delete Environment
							</DropdownMenuItem>
							<DropdownMenuItem
								class="text-destructive"
								onclick={() => (showDeleteProjectDialog = true)}
							>
								<Trash2 class="mr-2 size-4" />
								Delete Project
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>
		</div>
		</Motion>

		<!-- Content -->
		<div class="flex-1">
			<div class="mx-auto max-w-6xl px-3 py-3 sm:px-6 sm:py-4">
					<!-- Toolbar -->
					<Motion
						initial={{ opacity: 0, y: 10 }}
						animate={{ opacity: 1, y: 0 }}
						transition={{ duration: 0.25, delay: 0.1 }}
						let:motion
					>
					<div use:motion class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
						<div class="flex items-center gap-2">
							<span class="text-sm font-medium">
								Active ({filteredSecrets.length})
							</span>
							
							<!-- Sort Dropdown -->
							<DropdownMenu>
								<DropdownMenuTrigger>
									{#snippet child({ props })}
										<button
											{...props}
											class="flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
											class:text-primary={sortBy !== 'asc'}
										>
											<ArrowUpDown class="size-4" />
										</button>
									{/snippet}
								</DropdownMenuTrigger>
								<DropdownMenuContent align="start" class="w-48">
									<div class="px-2 py-1.5 text-xs font-semibold text-muted-foreground">SORT BY</div>
									<DropdownMenuItem onclick={() => (sortBy = 'asc')}>
										<ArrowUpAZ class="mr-2 size-4" />
										Ascending (A-Z)
										{#if sortBy === 'asc'}
											<Check class="ml-auto size-4" />
										{/if}
									</DropdownMenuItem>
									<DropdownMenuItem onclick={() => (sortBy = 'desc')}>
										<ArrowDownAZ class="mr-2 size-4" />
										Descending (Z-A)
										{#if sortBy === 'desc'}
											<Check class="ml-auto size-4" />
										{/if}
									</DropdownMenuItem>
									<DropdownMenuItem onclick={() => (sortBy = 'newest')}>
										<Clock class="mr-2 size-4" />
										Newest to oldest
										{#if sortBy === 'newest'}
											<Check class="ml-auto size-4" />
										{/if}
									</DropdownMenuItem>
									<DropdownMenuItem onclick={() => (sortBy = 'oldest')}>
										<Clock class="mr-2 size-4" />
										Oldest to newest
										{#if sortBy === 'oldest'}
											<Check class="ml-auto size-4" />
										{/if}
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
							
							<!-- Show/Hide All Button -->
							<button
								type="button"
								class="flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-muted"
								class:text-primary={showAllSecrets}
								class:text-muted-foreground={!showAllSecrets}
								onclick={toggleAllVisibility}
								title={showAllSecrets ? 'Hide all values' : 'Show all values'}
							>
								{#if showAllSecrets}
									<EyeOff class="size-4" />
								{:else}
									<Eye class="size-4" />
								{/if}
							</button>
						</div>
						<div class="flex flex-1 items-center gap-2 sm:flex-initial sm:justify-end">
							<div class="relative flex-1 sm:flex-initial">
								<Search class="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
								<Input
									type="text"
									placeholder="Search..."
									class="w-full pl-9 sm:w-64"
									bind:value={searchQuery}
								/>
							</div>
							<Button size="sm" onclick={() => (showAddSecretRow = true)} class="hidden sm:flex">
								<Plus class="mr-1 size-4" />
								Add Secret
							</Button>
						</div>
					</div>
					</Motion>

					<!-- Action Required: Missing Secrets -->
					{#if missingSecretsState.missing.length > 0 && !searchQuery}
						<div class="mb-6" transition:slide={{ duration: 200 }}>
							<div class="mb-3 flex items-center gap-2">
								<TriangleAlert class="size-4 text-amber-500" />
								<span class="text-sm font-medium text-amber-500">
									Action Required ({missingSecretsState.missing.length})
								</span>
							</div>
							<div class="space-y-2">
								{#each missingSecretsState.missing as missing (missing.key)}
									{@const isEditing = editingMissingKey === missing.key}
									<div
										class="group flex flex-col gap-2 rounded-lg border border-dashed border-amber-500/50 bg-amber-500/5 p-2 sm:flex-row sm:items-center sm:p-3"
										transition:slide={{ duration: 200 }}
									>
										<!-- Status Icon -->
										<div class="hidden size-8 items-center justify-center sm:flex">
											<TriangleAlert class="size-4 text-amber-500" />
										</div>
										
										<!-- Key -->
										<div class="flex h-10 items-center rounded-lg border border-amber-500/30 bg-card px-3 sm:w-72">
											<span class="truncate font-mono text-sm font-medium">{missing.key}</span>
										</div>
										
										{#if isEditing}
											<!-- Editing Mode: Value input + Save/Cancel -->
											<div class="flex flex-1 items-center gap-2">
												<div class="flex h-10 flex-1 items-center rounded-lg border border-border bg-card px-3">
													<input
														data-missing-input={missing.key}
														type="text"
														placeholder="Value"
														class="w-full bg-transparent font-mono text-sm outline-none placeholder:text-muted-foreground"
														bind:value={missingSecretValue}
														onkeydown={handleMissingKeydown}
													/>
												</div>
												<Button
													variant="ghost"
													size="sm"
													onclick={handleSaveMissingSecret}
													disabled={isAddingSecret}
												>
													{#if isAddingSecret}
														<LoaderCircle class="size-4 animate-spin" />
													{:else}
														Save
													{/if}
												</Button>
												<Button
													variant="ghost"
													size="sm"
													onclick={handleCancelMissingSecret}
													disabled={isAddingSecret}
												>
													Cancel
												</Button>
											</div>
										{:else}
											<!-- Default: Info & Add Value button -->
											<div class="flex flex-1 items-center justify-between gap-2">
												<span class="text-sm text-muted-foreground">
													Exists in: {missing.existsIn.join(', ')}
												</span>
												<Button
													variant="outline"
													size="sm"
													onclick={() => handleAddMissingSecret(missing.key)}
													class="shrink-0"
												>
													<Plus class="mr-1 size-4" />
													Add Value
												</Button>
											</div>
										{/if}
									</div>
								{/each}
							</div>
						</div>
					{/if}

					<!-- Save Error Alert -->
					{#if secretsState.saveError}
						<div class="mb-4 flex items-center justify-between rounded-lg border border-amber-500/50 bg-amber-500/10 px-4 py-3" transition:slide={{ duration: 200 }}>
							<div class="flex items-center gap-3">
								<TriangleAlert class="size-5 text-amber-500" />
								<p class="text-sm text-amber-600 dark:text-amber-400">
									<span class="font-medium">Warning:</span> {secretsState.saveError}. Your secret may have saved to other relays.
								</p>
							</div>
							<Button variant="ghost" size="sm" onclick={() => clearSaveError()}>
								Dismiss
							</Button>
						</div>
					{/if}

					<!-- Secrets List -->
					<Motion
						initial={{ opacity: 0 }}
						animate={{ opacity: 1 }}
						transition={{ duration: 0.25, delay: 0.15 }}
						let:motion
					>
					<div use:motion class="space-y-2">
						{#if secretsState.isLoading}
							<div class="flex items-center justify-center py-12">
								<LoaderCircle class="size-6 animate-spin text-muted-foreground" />
							</div>
						{:else if secretsState.error}
							<div class="rounded-lg border border-amber-500/50 bg-amber-500/10 p-6 text-center">
								<TriangleAlert class="mx-auto mb-3 size-8 text-amber-500" />
								<p class="font-medium text-amber-500">Cannot Load Secrets</p>
								<p class="mt-2 text-sm text-muted-foreground">{secretsState.error}</p>
								<p class="mt-4 text-sm text-muted-foreground">
									To manage secrets, log out and log back in using your nsec (private key) directly.
								</p>
							</div>
						{:else if filteredSecrets.length === 0 && !showAddSecretRow && missingSecretsState.missing.length === 0}
							<div class="py-12 text-center text-muted-foreground">
								{#if searchQuery}
									<p>No secrets match "{searchQuery}"</p>
								{:else}
									<p>No secrets yet</p>
									<p class="mt-1 text-sm">Click "Add Secret" to create your first secret.</p>
								{/if}
							</div>
						{:else}
							<!-- Add Secret Row -->
							{#if showAddSecretRow}
								<div data-add-secret-row class="flex flex-col gap-2 rounded-lg border border-border bg-card/50 p-2 sm:flex-row sm:items-center sm:border-0 sm:bg-transparent sm:p-0" transition:slide={{ duration: 200 }}>
									<!-- Status placeholder (hidden on mobile) -->
									<div class="hidden size-8 items-center justify-center sm:flex">
										<Circle class="size-4 text-muted-foreground/30" />
									</div>
									
									<!-- Key Pill -->
									<div class="flex h-10 items-center rounded-lg border border-border bg-card px-3 sm:w-72">
								<input
									bind:this={newSecretKeyInput}
									type="text"
									placeholder="SECRET_NAME"
									class="w-full bg-transparent font-mono text-sm outline-none placeholder:text-muted-foreground"
									bind:value={newSecretKey}
									oninput={handleKeyInput}
									onkeydown={handleKeydown}
								/>
									</div>
									
									<!-- Value Pill -->
									<div class="flex h-10 flex-1 items-center rounded-lg border border-border bg-card px-3">
										<input
											type="text"
											placeholder="Value"
											class="w-full bg-transparent font-mono text-sm outline-none placeholder:text-muted-foreground"
											bind:value={newSecretValue}
											onkeydown={handleKeydown}
										/>
									</div>
									
									<!-- Actions -->
									<div class="flex items-center justify-end gap-1">
										<Button
											variant="ghost"
											size="sm"
											onclick={handleAddSecret}
											disabled={isAddingSecret || !newSecretKey.trim()}
										>
											{#if isAddingSecret}
												<LoaderCircle class="size-4 animate-spin" />
											{:else}
												Save
											{/if}
										</Button>
										<Button
											variant="ghost"
											size="sm"
											onclick={() => {
												showAddSecretRow = false;
												newSecretKey = '';
												newSecretValue = '';
											}}
										>
											Cancel
										</Button>
									</div>
								</div>
							{/if}

							<!-- Secret Rows -->
							{#each filteredSecrets as secret (secret.key)}
								{@const edited = getEditedSecret(secret.key)}
								{@const status = getSecretStatus(secret.key)}
								{@const isHighlighted = highlightedKey === secret.key}
								<div 
									data-secret-key={secret.key}
									class="group flex flex-col gap-2 rounded-lg border border-border bg-card/50 p-2 transition-all duration-300 sm:flex-row sm:items-center sm:border-0 sm:bg-transparent sm:p-0 {isHighlighted ? 'outline outline-2 outline-primary outline-offset-4 !rounded-lg !bg-primary/5' : ''}"
									class:border-primary={status === 'dirty'}
									in:fade={{ duration: 200, delay: 50 }}
									animate:flip={{ duration: 300 }}
								>
									<!-- Mobile Header: Key + Status -->
									<div class="flex items-center justify-between sm:hidden">
										<div 
											class="flex h-9 flex-1 items-center rounded-lg border bg-card px-3 transition-colors"
											class:border-border={status !== 'dirty'}
											class:border-primary={status === 'dirty'}
										>
											<input
												type="text"
												class="w-full bg-transparent font-mono text-sm font-medium outline-none"
												value={edited.key}
												oninput={(e) => {
													const input = e.target as HTMLInputElement;
													const transformed = transformSecretKey(input.value);
													updateSecretKey(secret.key, transformed);
													input.value = transformed;
												}}
											/>
										</div>
										<div class="ml-2 flex items-center gap-1">
											{#if status === 'saving'}
												<LoaderCircle class="size-4 animate-spin text-muted-foreground" />
											{:else if status === 'saved'}
												<CircleCheck class="size-4 text-green-500" />
											{:else if status === 'dirty'}
												<CircleDot class="size-4 text-primary" />
											{:else}
												<Check class="size-4 text-muted-foreground/30" />
											{/if}
										</div>
									</div>

									<!-- Mobile Value Row -->
									<div class="flex items-center gap-2 sm:hidden">
										<div 
											class="flex h-9 flex-1 items-center rounded-lg border bg-card px-3 transition-colors"
											class:border-border={status !== 'dirty'}
											class:border-primary={status === 'dirty'}
										>
											{#if visibleSecrets.has(secret.key)}
												<input
													type="text"
													class="w-full bg-transparent font-mono text-sm text-muted-foreground outline-none"
													value={edited.value}
													oninput={(e) => updateSecretValue(secret.key, (e.target as HTMLInputElement).value)}
												/>
											{:else}
												<button
													type="button"
													class="flex-1 text-left font-mono text-sm text-muted-foreground"
													onclick={() => toggleVisibility(secret.key)}
												>
													{'*'.repeat(16)}
												</button>
											{/if}
										</div>
										<!-- Mobile actions always visible -->
										<button
											type="button"
											class="flex size-8 cursor-pointer items-center justify-center rounded transition-colors {copiedKey === secret.key ? 'text-green-500' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}"
											onclick={() => copyToClipboard(secret.key, edited.value)}
											title={copiedKey === secret.key ? 'Copied!' : 'Copy value'}
										>
											{#if copiedKey === secret.key}
												<Check class="size-4" />
											{:else}
												<Clipboard class="size-4" />
											{/if}
										</button>
										<button
											type="button"
											class="flex size-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
											onclick={() => toggleVisibility(secret.key)}
											title={visibleSecrets.has(secret.key) ? 'Hide value' : 'Show value'}
										>
											{#if visibleSecrets.has(secret.key)}
												<EyeOff class="size-4" />
											{:else}
												<Eye class="size-4" />
											{/if}
										</button>
										<DropdownMenu>
											<DropdownMenuTrigger>
												{#snippet child({ props })}
													<button
														{...props}
														class="flex size-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
													>
														<Ellipsis class="size-4" />
													</button>
												{/snippet}
											</DropdownMenuTrigger>
											<DropdownMenuContent align="end">
												<DropdownMenuItem
													class="text-destructive"
													onclick={() => handleDeleteSecret(secret.key)}
												>
													<Trash2 class="mr-2 size-4" />
													Delete
												</DropdownMenuItem>
											</DropdownMenuContent>
										</DropdownMenu>
									</div>

									<!-- Desktop Layout (hidden on mobile) -->
									<div class="hidden sm:flex sm:flex-1 sm:items-center sm:gap-2">
										<!-- Status Icon -->
										<div class="flex size-8 items-center justify-center">
											{#if status === 'saving'}
												<LoaderCircle class="size-4 animate-spin text-muted-foreground" />
											{:else if status === 'saved'}
												<CircleCheck class="size-4 text-green-500" />
											{:else if status === 'dirty'}
												<CircleDot class="size-4 text-primary" />
											{:else}
												<Check class="size-4 text-muted-foreground/30" />
											{/if}
										</div>

										<!-- Key Pill (Editable) -->
										<div 
											class="flex h-10 w-72 items-center rounded-lg border bg-card px-3 transition-colors"
											class:border-border={status !== 'dirty'}
											class:border-primary={status === 'dirty'}
										>
											<input
												type="text"
												class="w-full truncate bg-transparent font-mono text-sm font-medium outline-none"
												value={edited.key}
												oninput={(e) => {
													const input = e.target as HTMLInputElement;
													const transformed = transformSecretKey(input.value);
													updateSecretKey(secret.key, transformed);
													input.value = transformed;
												}}
											/>
										</div>

										<!-- Value Pill (Editable) -->
										<div 
											class="flex h-10 flex-1 items-center justify-between rounded-lg border bg-card px-3 transition-colors"
											class:border-border={status !== 'dirty'}
											class:border-primary={status === 'dirty'}
										>
											{#if visibleSecrets.has(secret.key)}
												<input
													type="text"
													class="flex-1 bg-transparent font-mono text-sm text-muted-foreground outline-none"
													value={edited.value}
													oninput={(e) => updateSecretValue(secret.key, (e.target as HTMLInputElement).value)}
												/>
											{:else}
												<button
													type="button"
													class="group/value relative flex-1 cursor-pointer text-left"
													onclick={() => toggleVisibility(secret.key)}
												>
													<span class="font-mono text-sm text-muted-foreground transition-opacity group-hover/value:opacity-0">
														{'*'.repeat(24)}
													</span>
													<span class="absolute inset-0 flex items-center text-sm text-muted-foreground opacity-0 transition-opacity group-hover/value:opacity-100">
														Click to reveal
													</span>
												</button>
											{/if}
											
											<!-- Right-aligned actions inside value pill -->
											<div class="ml-2 flex items-center gap-1">
												<button
													type="button"
													class="flex size-7 cursor-pointer items-center justify-center rounded transition-all {copiedKey === secret.key ? 'text-green-500 opacity-100' : 'text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground group-hover:opacity-100'}"
													onclick={() => copyToClipboard(secret.key, edited.value)}
													title={copiedKey === secret.key ? 'Copied!' : 'Copy value'}
												>
													{#if copiedKey === secret.key}
														<Check class="size-4" />
													{:else}
														<Clipboard class="size-4" />
													{/if}
												</button>
												
												<button
													type="button"
													class="flex size-7 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
													onclick={() => toggleVisibility(secret.key)}
													title={visibleSecrets.has(secret.key) ? 'Hide value' : 'Show value'}
												>
													{#if visibleSecrets.has(secret.key)}
														<EyeOff class="size-4" />
													{:else}
														<Eye class="size-4" />
													{/if}
												</button>
												
												<DropdownMenu>
													<DropdownMenuTrigger>
														{#snippet child({ props })}
															<button
																{...props}
																class="flex size-7 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
															>
																<Ellipsis class="size-4" />
															</button>
														{/snippet}
													</DropdownMenuTrigger>
													<DropdownMenuContent align="end">
														<DropdownMenuItem
															class="text-destructive"
															onclick={() => handleDeleteSecret(secret.key)}
														>
															<Trash2 class="mr-2 size-4" />
															Delete
														</DropdownMenuItem>
													</DropdownMenuContent>
												</DropdownMenu>
											</div>
										</div>
									</div>
								</div>
							{/each}
						{/if}
					</div>
					</Motion>
			</div>
		</div>

		<!-- Floating Add Button (mobile only) -->
		<div class="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-end p-4 sm:hidden">
			<DropdownMenu>
				<DropdownMenuTrigger>
					{#snippet child({ props })}
						<button
							{...props}
							class="pointer-events-auto flex cursor-pointer items-center gap-2 rounded-full bg-primary px-4 py-3 text-sm font-medium text-primary-foreground shadow-lg transition-colors hover:bg-primary/90"
						>
							<Plus class="size-5" />
						</button>
					{/snippet}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem onclick={() => (showAddSecretRow = true)}>
						<Plus class="mr-2 size-4" />
						Add Secret
					</DropdownMenuItem>
					<DropdownMenuItem onclick={() => (showImportModal = true)}>
						<Upload class="mr-2 size-4" />
						Import
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	{/if}
</div>

{#if project}
	<AddEnvironmentModal
		bind:open={showAddEnvModal}
		projectId={project.id}
		projectSlug={project.slug}
		onOpenChange={(v) => (showAddEnvModal = v)}
		onEnvironmentCreated={handleEnvironmentCreated}
	/>
{/if}

<CreateProjectModal
	bind:open={showCreateProjectModal}
	onOpenChange={(v) => (showCreateProjectModal = v)}
	onProjectCreated={() => {
		// Navigate to the new project after creation
		const newProject = projectsState.projects[projectsState.projects.length - 1];
		if (newProject) {
			goto(`/admin/projects/${newProject.slug}`);
		}
	}}
/>

{#if project && selectedEnv}
	<ExportSecretsModal
		bind:open={showExportModal}
		secrets={secretsState.secrets}
		projectName={project.displayName}
		environmentName={selectedEnv.name}
		onOpenChange={(v) => (showExportModal = v)}
	/>

	<ImportSecretsModal
		bind:open={showImportModal}
		existingSecrets={secretsState.secrets}
		onOpenChange={(v) => (showImportModal = v)}
		onImport={handleImportSecrets}
	/>

	<MultiEnvSaveModal
		bind:open={showMultiEnvSaveModal}
		secretKey={pendingSecretKey}
		secretValue={pendingSecretValue}
		secrets={isGlobalSaveMode ? pendingSecrets : []}
		currentEnvSlug={selectedEnv.slug}
		environments={project.environments}
		onOpenChange={(v) => {
			showMultiEnvSaveModal = v;
			if (!v) {
				// Reset global save mode when modal closes
				isGlobalSaveMode = false;
				pendingSecrets = [];
			}
		}}
		onSave={handleMultiEnvSave}
	/>
{/if}

<!-- Copy Toast Notification -->
{#if copiedKey}
	<div 
		class="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 transform"
		transition:slide={{ duration: 150 }}
	>
		<div class="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-2 shadow-lg">
			<Check class="size-4 text-green-500" />
			<span class="text-sm">Copied to clipboard</span>
		</div>
	</div>
{/if}

<!-- Delete Project Confirmation Dialog -->
<Dialog bind:open={showDeleteProjectDialog} onOpenChange={(v) => (showDeleteProjectDialog = v)}>
	<DialogContent class="sm:max-w-md">
		<DialogHeader>
			<DialogTitle class="flex items-center gap-2">
				<TriangleAlert class="size-5 text-destructive" />
				Delete Project
			</DialogTitle>
			<DialogDescription>
				Are you sure you want to delete <strong>{project?.displayName}</strong>? This will permanently delete all environments and secrets in this project. This action cannot be undone.
			</DialogDescription>
		</DialogHeader>
		<DialogFooter class="gap-2 sm:gap-0">
			<Button variant="outline" onclick={() => (showDeleteProjectDialog = false)} disabled={isDeleting}>
				Cancel
			</Button>
			<Button variant="destructive" onclick={handleDeleteProject} disabled={isDeleting}>
				{#if isDeleting}
					<LoaderCircle class="mr-2 size-4 animate-spin" />
					Deleting...
				{:else}
					Delete Project
				{/if}
			</Button>
		</DialogFooter>
	</DialogContent>
</Dialog>

<!-- Delete Environment Confirmation Dialog -->
<Dialog bind:open={showDeleteEnvDialog} onOpenChange={(v) => (showDeleteEnvDialog = v)}>
	<DialogContent class="sm:max-w-md">
		<DialogHeader>
			<DialogTitle class="flex items-center gap-2">
				<TriangleAlert class="size-5 text-destructive" />
				Delete Environment
			</DialogTitle>
			<DialogDescription>
				Are you sure you want to delete the <strong>{selectedEnv?.name}</strong> environment? All secrets in this environment will be permanently deleted. This action cannot be undone.
			</DialogDescription>
		</DialogHeader>
		<DialogFooter class="gap-2 sm:gap-0">
			<Button variant="outline" onclick={() => (showDeleteEnvDialog = false)} disabled={isDeleting}>
				Cancel
			</Button>
			<Button variant="destructive" onclick={handleDeleteEnvironment} disabled={isDeleting}>
				{#if isDeleting}
					<LoaderCircle class="mr-2 size-4 animate-spin" />
					Deleting...
				{:else}
					Delete Environment
				{/if}
			</Button>
		</DialogFooter>
	</DialogContent>
</Dialog>
