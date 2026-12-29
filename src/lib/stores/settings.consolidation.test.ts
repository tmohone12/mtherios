import { describe, expect, it } from 'vitest';
import { migrateConsolidatedProfiles, SERVICE_DEFINITIONS, SERVICE_PROFILES, type ServiceConfig } from './settings.svelte';

const config = (model: string): ServiceConfig => ({
	model, temperature: 0.3, maxTokens: 900, systemPromptOverride: 'Keep evidence links.', enabled: false, profileId: 'specialist',
});

describe('service profile consolidation', () => {
	it('does not offer retired extraction or browser helpers', () => {
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('classifier');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'memoryContext')?.serviceIds).not.toContain('classifier');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'guidance')).toBeUndefined();
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('suggestions');
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('storySetupAssist');
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('smallBrain');
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('dialogue');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'dialogue')).toBeUndefined();
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('actionChoices');
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('activeRecall');
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('worldSimulation');
		expect(SERVICE_DEFINITIONS).not.toHaveProperty('batchAuthoring');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'assistant')?.serviceIds).toEqual(['assistant']);
		expect(SERVICE_PROFILES.find(profile => profile.id === 'narrative')?.serviceIds).not.toContain('storySetupAssist');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'narrative')?.serviceIds).not.toContain('smallBrain');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'narrative')?.serviceIds).not.toContain('activeRecall');
		expect(SERVICE_PROFILES.find(profile => profile.id === 'narrative')?.serviceIds).not.toContain('worldSimulation');
	});
	it('preserves specialist settings and moves old group models into task overrides once', () => {
		const original = { actorDecision: config('typesafe/jev-1.13'), loreManagement: config('') };
		const models = { narrative: 'narrator', worldState: 'old-world', lorebook: 'old-lore' };
		const migrated = migrateConsolidatedProfiles(original, models);
		expect(migrated.configs.actorDecision).toEqual(original.actorDecision);
		expect(migrated.configs).not.toHaveProperty('classifier');
		expect(migrated.configs.characterUpdate.model).toBe('old-world');
		expect(migrated.configs.loreManagement).toEqual({ ...original.loreManagement, model: 'old-lore' });
		expect(migrated.models.memoryContext).toBe('old-lore');
		expect(migrateConsolidatedProfiles(migrated.configs, migrated.models)).toEqual(migrated);
	});
	it('keeps an old Active Recall choice in storage without creating a new service config', () => {
		const original = { activeRecall: config('legacy-model'), worldSimulation: config('legacy-world-model'), dialogue: config('legacy-dialogue-model') };
		const migrated = migrateConsolidatedProfiles(original, { worldState: 'old-world' });
		expect(migrated.configs.activeRecall).toEqual(original.activeRecall);
		expect(migrated.configs.worldSimulation).toEqual(original.worldSimulation);
		expect(migrated.configs.dialogue).toEqual(original.dialogue);
		expect(migrateConsolidatedProfiles({}, { worldState: 'old-world' }).configs).not.toHaveProperty('activeRecall');
		expect(migrateConsolidatedProfiles({}, { worldState: 'old-world' }).configs).not.toHaveProperty('dialogue');
		expect(migrateConsolidatedProfiles({}, { worldState: 'old-world' }).configs).not.toHaveProperty('smallBrain');
		expect(migrateConsolidatedProfiles({}, { worldState: 'old-world' }).configs).not.toHaveProperty('worldSimulation');
	});
});
