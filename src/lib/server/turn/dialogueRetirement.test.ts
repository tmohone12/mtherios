import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { activeModelTasks, modelTaskDefinition } from '$lib/contracts/modelTasks';
import { gmTurnReceiptSchema } from '$lib/contracts/memory';
import { llmServiceSettingSchema } from '$lib/contracts/engine';
import * as dialogue from './dialoguePass';

const root = process.cwd();

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === '.svelte-kit') continue;
			found.push(...sourceFiles(full));
		} else if (/\.(?:ts|js|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !full.includes(`${path.sep}__tests__${path.sep}`)) {
			found.push(full);
		}
	}
	return found;
}

describe('retired NPC dialogue rewrite pass', () => {
	it('keeps only the inert retired task ID, while GM-led narration and Decisions stay active', () => {
		expect(modelTaskDefinition('dialogue')).toMatchObject({
			id: 'dialogue',
			label: 'NPC dialogue pass (retired)',
			owner: 'retired',
			trigger: 'explicit_tool',
			defaultEnabled: false,
			budget: { maxRequests: 0 },
			status: 'retired',
		});
		expect(activeModelTasks().map(task => task.id)).not.toContain('dialogue');
		for (const control of ['narrative', 'classifier', 'actorDecision']) {
			expect(activeModelTasks().map(task => task.id)).toContain(control);
		}
	});

	it('removes the rewrite request, prompt, validation and selection while keeping shared speaker attribution', () => {
		expect(typeof dialogue.npcDialogueSpans).toBe('function');
		for (const removed of ['buildNpcDialogueRequest', 'buildNpcDialoguePrompt', 'selectNpcDialogueSpans', 'applyNpcDialogue', 'validatedNpcDialogueLines']) {
			expect(Object.hasOwn(dialogue, removed)).toBe(false);
		}
		const draft = 'Mara says “We hold the gate.”';
		const spans = dialogue.npcDialogueSpans(draft, '', [{ id: 'mara', name: 'Mara' }]);
		expect(spans).toEqual([{ index: 0, start: draft.indexOf('“'), end: draft.length, text: 'We hold the gate.', quote: '“', speakerId: 'mara', speakerName: 'Mara' }]);
		const forbidden = /\b(?:buildNpcDialogueRequest|buildNpcDialoguePrompt|selectNpcDialogueSpans|applyNpcDialogue|validatedNpcDialogueLines|turnDialogueSelection|dialogueEnabled|dialoguePassStatus|dialogueMode|dialogue_rewrite_requires_final_source)\b|Voicing NPC dialogue|turn\.dialogue|metadata\.dialoguePass|revises quoted NPC speech/i;
		const offenders = sourceFiles(path.join(root, 'src'))
			.filter(file => path.relative(root, file) !== path.join('src', 'lib', 'contracts', 'modelTasks.ts'))
			.filter(file => file !== path.join(root, 'src', 'lib', 'server', 'turn', 'dialogueRetirement.test.ts'))
			.filter(file => forbidden.test(fs.readFileSync(file, 'utf8')))
			.map(file => path.relative(root, file));
		expect(offenders).toEqual([]);
		// Shared attribution survives in its other owners.
		for (const file of ['src/lib/server/turn/promptPacket.ts', 'src/lib/server/turn/sceneFloor.ts', 'src/lib/server/turn/turnDecisions.ts']) {
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toContain('npcDialogueSpans');
		}
	});

	it('reads old dialogue receipts and strict settings without allowing them to activate anything', () => {
		const oldReceipt = gmTurnReceiptSchema.parse({
			steps: [{ id: 'dialogue', label: 'Voicing NPC dialogue', status: 'failed', detail: 'fallback' }],
			tools: [],
			context: { recentEntries: 1, memoryNodes: 0, wikiChunks: 0, timelineEvents: 0, totalTokens: 10, truncated: false },
			changes: { statePatches: 0, events: 0, memoryNodes: 0 },
			stateExtractionMode: 'none',
			warningCount: 1,
		});
		expect(oldReceipt.steps.find(step => step.id === 'dialogue')?.status).toBe('failed');
		const oldSetting = llmServiceSettingSchema.parse({
			serviceId: 'dialogue', providerType: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'old-dialogue',
			enabled: true, systemPromptOverride: 'Old voice guidance.', metadata: { source: 'frontend_settings', dialogueMode: 'important' },
		});
		expect(oldSetting.metadata.dialogueMode).toBe('important');
		expect(oldSetting.systemPromptOverride).toBe('Old voice guidance.');
	});
});
