import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import {
	MODEL_ROLES,
	activeModelTasks,
	modelRoleIds,
	type ModelRoleId,
	type ModelServiceTier,
	type ModelSettingsProfileView,
	type ModelSettingsView,
} from '$lib/contracts/modelTasks';
import RoleDrawer from './RoleDrawer.svelte';
import RoleRow from './RoleRow.svelte';

// Server render of the first paint (no effects, so no price lookup runs): where the Service tier
// choice appears, what it shows selected, and the row pill.

const OPENROUTER = { providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' };

function profile(id: string, fields: Partial<ModelSettingsProfileView>): ModelSettingsProfileView {
	return { id, name: id, ...OPENROUTER, model: 'model', contextWindowTokens: null, capabilities: {}, generation: { temperature: 0.8, maxTokens: 8192 },
		metadata: {}, revision: 1, apiKeyConfigured: true, ...fields };
}

function view(gmTier: ModelServiceTier | null, gmProvider: 'openrouter' | 'nanogpt' = 'openrouter', taskParameters: Record<string, Record<string, unknown>> = {}): ModelSettingsView {
	const profiles = [
		profile('gm', { model: 'google/gemini-4-argon', ...(gmProvider === 'nanogpt' ? { providerType: 'nanogpt', baseUrl: 'https://nano-gpt.com/api/v1', apiKeyRef: 'env:NANOGPT_API_KEY' } : {}),
			generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', ...(gmTier ? { serviceTier: gmTier } : {}) } }),
		profile('jev', { model: '~typesafe/jev-latest', contextWindowTokens: 32000 }),
		profile('muse', { model: 'meta/muse-image' }),
	];
	const roleProfiles: Partial<Record<ModelRoleId, string>> = { gameMaster: 'gm', decisions: 'jev', image: 'muse' };
	return {
		revision: 'r1',
		profiles,
		roles: modelRoleIds.map(role => ({ ...MODEL_ROLES[role], setting: roleProfiles[role]
			? { role, profileId: roleProfiles[role]!, fallbackProfileIds: [], metadata: {}, revision: 1 } : null })),
		tasks: activeModelTasks().map(definition => {
			const used = profiles.find(item => item.id === roleProfiles[definition.role]);
			const parameters = taskParameters[definition.id];
			const override = parameters ? { taskId: definition.id, profileId: null, enabled: null, parameters, systemPromptOverride: null, fallbackProfileIds: [], budget: {}, metadata: {}, revision: 1 } : null;
			return { definition, override, provenance: {
				taskId: definition.id, role: definition.role, source: used ? 'role' : 'none', profileId: used?.id ?? null, profileRevision: used ? 1 : null,
				providerType: used?.providerType ?? null, model: used?.model ?? null, enabled: definition.defaultEnabled, enabledSource: 'task_default',
				overriddenParameters: [], fallbackProfileIds: [], limits: { maxTokens: null, contextWindowTokens: null, maxRequests: definition.budget.maxRequests },
				settingsRevision: 'r1', status: used ? 'ready' : 'needs_configuration', reason: null } };
		}),
		environmentDefaults: { gameMaster: null, classifier: null, summaries: null },
		keys: [],
		retiredOverrides: [],
	};
}

const noop = async () => ({ ok: true as const });
const drawer = (settings: ModelSettingsView, role: ModelRoleId) => render(RoleDrawer, {
	props: { view: settings, role, panelId: `drawer-${role}`, onIntent: noop, onNavigate: () => {}, onClose: () => {} },
}).body;
const row = (settings: ModelSettingsView, role: ModelRoleId) => render(RoleRow, {
	props: { view: settings, role, connections: [], openPanel: null, onTogglePanel: () => {}, onClosePanel: () => {}, onIntent: noop, onNavigate: () => {}, onAddKey: () => {} },
}).body;

function tierButton(body: string, label: string): string {
	const group = body.slice(body.indexOf('Service tier'));
	const end = group.indexOf(`<span>${label}</span>`);
	return group.slice(group.lastIndexOf('<button', end), end);
}

describe('service tier choice', () => {
	it('offers Standard, Flex and Priority for an OpenRouter job, Standard selected when nothing is saved', () => {
		const body = drawer(view(null), 'gameMaster');
		expect(body).toContain('Service tier');
		expect(tierButton(body, 'Standard')).toContain('aria-pressed="true"');
		expect(tierButton(body, 'Flex')).toContain('aria-pressed="false"');
		expect(tierButton(body, 'Priority')).toContain('aria-pressed="false"');
		expect(body).toContain('if flex is busy, the request retries at standard');
	});

	it('shows a saved tier as selected', () => {
		const body = drawer(view('flex'), 'gameMaster');
		expect(tierButton(body, 'Flex')).toContain('aria-pressed="true"');
		expect(tierButton(body, 'Standard')).toContain('aria-pressed="false"');
	});

	it('leaves the choice out for Decisions, Image generation and other providers', () => {
		expect(drawer(view(null), 'decisions')).not.toContain('Service tier');
		expect(drawer(view(null), 'image')).not.toContain('Service tier');
		expect(drawer(view(null, 'nanogpt'), 'gameMaster')).not.toContain('Service tier');
	});

	it('says when the row\'s own job runs another tier, including standard under a Flex row', () => {
		const standardJob = view('flex', 'openrouter', { narrative: { serviceTier: null } });
		const body = drawer(standardJob, 'gameMaster');
		expect(tierButton(body, 'Flex')).toContain('aria-pressed="true"');
		expect(body).toMatch(/runs with Standard tier \(its own setting\)/);
		expect(row(standardJob, 'gameMaster')).not.toContain('tier-pill');
		const flexJob = view(null, 'openrouter', { narrative: { serviceTier: 'flex' } });
		expect(drawer(flexJob, 'gameMaster')).toMatch(/runs with Flex tier \(its own setting\)/);
		expect(row(flexJob, 'gameMaster')).toMatch(/tier-pill[^"]*"[^>]*>Flex</);
		// No note when the job follows the row.
		expect(drawer(view('flex'), 'gameMaster')).not.toContain('its own setting');
	});

	it('marks the job row with its tier pill only when a tier is set', () => {
		expect(row(view('flex'), 'gameMaster')).toMatch(/class="ui-pill[^"]*tier-pill[^"]*"[^>]*>Flex</);
		expect(row(view('priority'), 'gameMaster')).toMatch(/tier-pill[^"]*"[^>]*>Priority</);
		expect(row(view(null), 'gameMaster')).not.toContain('tier-pill');
		expect(row(view('flex', 'nanogpt'), 'gameMaster')).not.toContain('tier-pill');
	});

	it('keeps retired batch pricing and enablement out of the Authoring drawer while keeping agent run limits', () => {
		const body = drawer(view(null), 'authoring');
		for (const removed of ['Batch helpers', 'Max batch spend', 'Input USD per million tokens', 'Output USD per million tokens']) {
			expect(body, removed).not.toContain(removed);
		}
		expect(body).toContain('Agent run limits');
		expect(body).toContain('Assistant');
	});
});
