import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as processor from './processor';
import { backendJobTypes } from './outbox';

const root = process.cwd();

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === '.svelte-kit') continue;
			found.push(...sourceFiles(full));
		} else if (/\.(?:ts|js|mjs|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !full.includes(`${path.sep}__tests__${path.sep}`)) {
			found.push(full);
		}
	}
	return found;
}

describe('retired faction simulation and NPC background rules', () => {
	it('removes the autonomy shell and orphan tests while keeping the eligibility owner', () => {
		for (const removed of [
			'src/lib/server/factions/autonomy.ts',
			'src/lib/server/factions/autonomy.jev.test.ts',
			'src/lib/server/jobs/npcBackground.test.ts',
		]) {
			expect(fs.existsSync(path.join(root, removed))).toBe(false);
		}
		expect(fs.existsSync(path.join(root, 'src/lib/services/ai/context/factionEligibility.ts'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/lib/services/ai/context/factionEligibility.test.ts'))).toBe(true);
	});

	it('does not export or reference retired faction move, world tick or NPC background helpers', () => {
		for (const name of [
			'buildFactionMovePlan',
			'inferFactionDoctrine',
			'eligibleFactionMoveVariants',
			'selectFactionWorldTickCandidates',
			'isExplicitDynasticParticipant',
			'validFactionTag',
			'factionProjectIsAutonomous',
			'factionCanStartAutonomousProject',
			'factionProjectIsReady',
			'factionProjectPausesAmbient',
			'factionIsCurrentEra',
			'repeatsFactionMove',
			'chooseFactionTarget',
			'eligibleNpcBackgroundActors',
			'worldTickEventId',
			'worldTickActionKey',
			'factionMoveWakesPlotDirector',
			'hasCurrentStoryFactionSimulationMetadata',
			'factionCanReceiveCharacterTagSync',
			'canonicalFactionIdentity',
			'isWorldSimEligibleFaction',
			'FactionDoctrineKind',
			'FactionMovePlan',
			'FactionMoveVariant',
			'FactionProjectSeed',
		]) {
			expect(Object.hasOwn(processor, name)).toBe(false);
		}
		const forbidden = /\b(?:buildFactionMovePlan|inferFactionDoctrine|eligibleFactionMoveVariants|selectFactionWorldTickCandidates|isExplicitDynasticParticipant|validFactionTag|factionProjectIsAutonomous|factionCanStartAutonomousProject|factionProjectIsReady|factionProjectPausesAmbient|factionIsCurrentEra|repeatsFactionMove|chooseFactionTarget|eligibleNpcBackgroundActors|worldTickEventId|worldTickActionKey|factionMoveWakesPlotDirector|hasCurrentStoryFactionSimulationMetadata|factionCanReceiveCharacterTagSync)\b|factions\/autonomy/;
		const offenders = [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'scripts'))]
			.filter((file) => forbidden.test(fs.readFileSync(file, 'utf8')))
			.map((file) => path.relative(root, file));
		expect(offenders).toEqual([]);
	});

	it('keeps active pressure, intention review and the held NPC background job unchanged', () => {
		const source = fs.readFileSync(path.join(root, 'src/lib/server/jobs/processor.ts'), 'utf8');
		expect(source).toContain('isWorldSimEligibleFaction(faction, faction.entityId ? factionEntityById.get(faction.entityId) : null)');
		expect(source).toContain('await advanceNegotiation(job.storyId, settlementStepId)');
		expect(source).toContain('await reviewFactionIntentions(job.storyId, job.id');
		expect(source).toContain("case 'evaluate_world_sim_tick':");
		expect(source).toContain("case 'evaluate_npc_background_action':");
		expect(source).toContain("reason: 'individual_portrayal_owned_by_main_gm'");
		expect(typeof processor.factionIsOperational).toBe('function');
		expect(typeof processor.stableId).toBe('function');
		expect(backendJobTypes).toContain('evaluate_world_sim_tick');
		expect(backendJobTypes).toContain('evaluate_npc_background_action');
	});
});
