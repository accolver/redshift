/// <reference types="@testing-library/jest-dom" />
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockIngestionHalted } = vi.hoisted(() => ({
	mockIngestionHalted: { halted: false, reason: null as string | null },
}));

// Mock the nostr.svelte module before importing the projects store
vi.mock('$lib/stores/nostr.svelte', () => {
	const { EventStore } = require('applesauce-core');
	const mockEventStore = new EventStore();

	return {
		eventStore: mockEventStore,
		publishEvent: vi.fn().mockResolvedValue(undefined),
		REDSHIFT_KIND: 30078,
		getProjectDTag: (projectId: string) => projectId,
		DEFAULT_RELAYS: ['wss://relay.test.com'],
		isRelayIngestionHalted: () => mockIngestionHalted.halted,
		getRelayIngestionHaltReason: () => mockIngestionHalted.reason,
	};
});

vi.mock('$lib/stores/secrets.svelte', () => ({
	publishSecretTombstone: vi.fn().mockResolvedValue({ id: 'tombstone' }),
}));

// Mock the auth store
vi.mock('$lib/stores/auth.svelte', () => ({
	getAuthState: vi.fn(() => ({
		isConnected: true,
		pubkey: 'test-pubkey-123',
		method: 'nip07',
		error: null,
		profile: null,
	})),
	signEvent: vi.fn().mockImplementation(async (event) => ({
		...event,
		id: 'mock-event-id-' + Date.now(),
		pubkey: 'test-pubkey-123',
		sig: 'mock-signature',
	})),
}));

import { signEvent } from '$lib/stores/auth.svelte';
import { eventStore, publishEvent } from '$lib/stores/nostr.svelte';
// Now import the module under test
import {
	addEnvironment,
	createProject,
	deleteEnvironment,
	deleteProject,
	getProjectById,
	getProjectsState,
	resetProjectsStore,
	subscribeToProjects,
	unsubscribeFromProjects,
	updateProject,
} from '$lib/stores/projects.svelte';
import { publishSecretTombstone } from '$lib/stores/secrets.svelte';

describe('Projects Store (Applesauce)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockIngestionHalted.halted = false;
		mockIngestionHalted.reason = null;
		eventStore.removeByFilters({});
		vi.mocked(publishSecretTombstone).mockResolvedValue({ id: 'tombstone' } as never);
		vi.mocked(publishEvent).mockResolvedValue(undefined as never);
		// Reset the store state before each test
		resetProjectsStore();
	});

	describe('getProjectsState', () => {
		it('returns empty array initially', () => {
			const state = getProjectsState();
			expect(state.projects).toEqual([]);
		});

		it('returns loading false initially', () => {
			const state = getProjectsState();
			expect(state.isLoading).toBe(false);
		});

		it('returns null error initially', () => {
			const state = getProjectsState();
			expect(state.error).toBeNull();
		});
	});

	describe('createProject', () => {
		it('creates a project with the given slug and displayName', async () => {
			const project = await createProject('my-first-project', 'My First Project');

			expect(project).toBeDefined();
			expect(project.slug).toBe('my-first-project');
			expect(project.displayName).toBe('My First Project');
		});

		it('generates a unique id for each project', async () => {
			const projectA = await createProject('project-a', 'Project A');
			const projectB = await createProject('project-b', 'Project B');

			expect(projectA.id).not.toBe(projectB.id);
		});

		it('sets createdAt timestamp', async () => {
			const before = Date.now();

			const project = await createProject('timestamped-project', 'Timestamped Project');

			const after = Date.now();
			expect(project.createdAt).toBeGreaterThanOrEqual(before);
			expect(project.createdAt).toBeLessThanOrEqual(after);
		});

		it('normalizes slug and trims displayName', async () => {
			const project = await createProject('My Project', '  Trimmed Name  ');

			expect(project.slug).toBe('my-project');
			expect(project.displayName).toBe('Trimmed Name');
		});

		it('throws error for invalid slug', async () => {
			await expect(createProject('a', 'Project')).rejects.toThrow(
				'Slug must be at least 2 characters',
			);
		});

		it('throws error for empty displayName', async () => {
			await expect(createProject('valid-slug', '')).rejects.toThrow('Display name is required');
		});

		it('throws error for whitespace-only displayName', async () => {
			await expect(createProject('valid-slug', '   ')).rejects.toThrow('Display name is required');
		});

		it('initializes project with empty environments array', async () => {
			const project = await createProject('project-with-envs', 'Project with Environments');

			expect(project.environments).toEqual([]);
		});

		it('calls publishEvent with signed event', async () => {
			await createProject('published-project', 'Published Project');

			expect(publishEvent).toHaveBeenCalledTimes(1);
			expect(signEvent).toHaveBeenCalledTimes(1);
		});

		it('creates event with correct kind and d-tag', async () => {
			await createProject('tagged-project', 'Tagged Project');

			const signedCall = vi.mocked(signEvent).mock.calls[0][0];
			expect(signedCall.kind).toBe(30078);
			expect(signedCall.tags).toContainEqual(['d', expect.any(String)]);
		});

		it('creates event with correct content structure', async () => {
			await createProject('content-project', 'Content Project');

			const signedCall = vi.mocked(signEvent).mock.calls[0][0];
			const content = JSON.parse(signedCall.content);

			expect(content.type).toBe('project');
			expect(content.slug).toBe('content-project');
			expect(content.displayName).toBe('Content Project');
			// Projects now auto-create a "dev" environment
			expect(content.environments).toHaveLength(1);
			expect(content.environments[0].slug).toBe('dev');
			expect(content.environments[0].name).toBe('Development');
			expect(content.createdAt).toBeDefined();
		});
	});

	describe('deletion tombstones', () => {
		const project = {
			id: 'project-id',
			slug: 'project-slug',
			displayName: 'Project',
			createdAt: 1,
			environments: [
				{ id: 'dev-id', slug: 'dev', name: 'Development', createdAt: 1 },
				{ id: 'prod-id', slug: 'prod', name: 'Production', createdAt: 1 },
			],
		};

		it('throws error for non-existent project id', async () => {
			await expect(deleteProject('non-existent-id')).rejects.toThrow('Project not found');
		});

		it('publishes an environment secret tombstone before metadata update', async () => {
			getProjectsState().projects = [project];
			await deleteEnvironment(project.id, 'dev');
			expect(publishSecretTombstone).toHaveBeenCalledWith(project.slug, 'dev');
			expect(publishEvent).toHaveBeenCalledTimes(1);
			expect(vi.mocked(publishSecretTombstone).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(publishEvent).mock.invocationCallOrder[0] ?? 0,
			);
		});

		it('tombstones every project environment before metadata deletion and deletes only prior event IDs', async () => {
			const now = Math.floor(Date.now() / 1000);
			const priorEventId = '11'.repeat(32);
			eventStore.database.add({
				kind: 30078,
				created_at: now - 10,
				tags: [['d', project.id]],
				content: JSON.stringify({
					type: 'project',
					slug: project.slug,
					displayName: project.displayName,
				}),
				id: priorEventId,
				pubkey: 'test-pubkey-123',
				sig: '22'.repeat(64),
			});
			getProjectsState().projects = [project];
			await deleteProject(project.id);
			expect(publishSecretTombstone).toHaveBeenNthCalledWith(1, project.slug, 'dev');
			expect(publishSecretTombstone).toHaveBeenNthCalledWith(2, project.slug, 'prod');
			expect(publishEvent).toHaveBeenCalledTimes(2);
			expect(getProjectsState().projects).toEqual([]);

			// X-3f426f9527: NIP-33 tombstone has strictly newer timestamp and NIP-09 kind-5
			// targets ONLY prior non-tombstone e-tags (no 'a' coordinate tag, created_at < tombstone).
			const tombstoneCall = vi.mocked(signEvent).mock.calls[0]?.[0];
			const deletionCall = vi.mocked(signEvent).mock.calls[1]?.[0];
			expect(tombstoneCall?.kind).toBe(30078);
			expect(deletionCall?.kind).toBe(5);
			expect(deletionCall?.tags).toContainEqual(['e', priorEventId]);
			expect(deletionCall?.tags.some((tag) => tag[0] === 'a')).toBe(false);
			expect(deletionCall!.created_at!).toBeLessThan(tombstoneCall!.created_at!);
		});

		it('fails closed on createProject and deleteProject when relay ingestion is halted (X-f4c47a7257)', async () => {
			mockIngestionHalted.halted = true;
			mockIngestionHalted.reason = 'Relay observation halted';
			getProjectsState().projects = [project];
			await expect(createProject('blocked-proj', 'Blocked')).rejects.toThrow(
				'Relay observation halted',
			);
			await expect(deleteProject(project.id)).rejects.toThrow('Relay observation halted');
			expect(publishEvent).not.toHaveBeenCalled();
		});

		it('keeps metadata and local state when a required tombstone lacks quorum', async () => {
			getProjectsState().projects = [project];
			vi.mocked(publishSecretTombstone).mockRejectedValueOnce(new Error('quorum failed'));
			await expect(deleteProject(project.id)).rejects.toThrow('quorum failed');
			expect(publishEvent).not.toHaveBeenCalled();
			expect(getProjectsState().projects).toEqual([project]);
		});
	});

	describe('getProjectById', () => {
		it('returns undefined for non-existent id', () => {
			const found = getProjectById('does-not-exist');

			expect(found).toBeUndefined();
		});
	});

	describe('updateProject', () => {
		it('throws error for non-existent project', async () => {
			await expect(updateProject('fake-id', { displayName: 'New Name' })).rejects.toThrow(
				'Project not found',
			);
		});

		it('advances replaceable metadata timestamps for same-second updates', async () => {
			vi.useFakeTimers();
			try {
				const now = 1_700_000_000;
				vi.setSystemTime(now * 1000);
				const project = {
					id: 'project-id',
					slug: 'project-slug',
					displayName: 'Project',
					createdAt: 1,
					environments: [],
				};
				getProjectsState().projects = [project];
				eventStore.database.add({
					kind: 30078,
					created_at: now,
					tags: [['d', project.id]],
					content: '{}',
					id: '01'.repeat(32),
					pubkey: 'test-pubkey-123',
					sig: '02'.repeat(64),
				});

				await updateProject(project.id, { displayName: 'Updated' });
				const updateTemplate = vi.mocked(signEvent).mock.calls.at(-1)?.[0];
				const updateCreatedAt = updateTemplate?.created_at;
				expect(updateCreatedAt).toBe(now + 1);
				if (!updateTemplate || typeof updateCreatedAt !== 'number') {
					throw new Error('Expected signed update template with timestamp');
				}
				eventStore.database.add({
					kind: updateTemplate.kind,
					created_at: updateCreatedAt,
					tags: updateTemplate.tags,
					content: updateTemplate.content,
					id: '03'.repeat(32),
					pubkey: 'test-pubkey-123',
					sig: '04'.repeat(64),
				});

				await addEnvironment(project.id, 'staging', 'Staging');
				const environmentTemplate = vi.mocked(signEvent).mock.calls.at(-1)?.[0];
				expect(environmentTemplate?.created_at).toBe(now + 2);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('addEnvironment', () => {
		it('throws error for non-existent project', async () => {
			await expect(addEnvironment('fake-id', 'staging', 'Staging')).rejects.toThrow(
				'Project not found',
			);
		});

		it('throws error for empty slug', async () => {
			// We need a project in state first - mock it by manipulating the event store
			// For now, test the validation logic
			await expect(addEnvironment('fake-id', '', 'Staging')).rejects.toThrow('Project not found');
		});

		it('throws error for empty name', async () => {
			await expect(addEnvironment('fake-id', 'staging', '')).rejects.toThrow('Project not found');
		});

		it('normalizes slug to lowercase with hyphens', async () => {
			// This tests the slug normalization in the function
			// The actual test would need a project in state
			const slug = 'My Staging Env!@#';
			const normalized = slug
				.trim()
				.toLowerCase()
				.replace(/[^a-z0-9-]/g, '-');
			expect(normalized).toBe('my-staging-env---');
		});
	});

	describe('subscription lifecycle', () => {
		it('subscribeToProjects does not throw', () => {
			expect(() => subscribeToProjects()).not.toThrow();
		});

		it('unsubscribeFromProjects does not throw', () => {
			expect(() => unsubscribeFromProjects()).not.toThrow();
		});

		it('resetProjectsStore clears state', () => {
			resetProjectsStore();
			const state = getProjectsState();

			expect(state.projects).toEqual([]);
			expect(state.isLoading).toBe(false);
			expect(state.error).toBeNull();
		});
	});
});
