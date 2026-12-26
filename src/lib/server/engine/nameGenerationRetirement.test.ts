import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { activeModelTasks, modelTaskDefinition } from '$lib/contracts/modelTasks';
import { agentToolSchema } from '$lib/contracts/agentTools';
import * as generatedNames from './generatedNames';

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

describe('retired model-driven GM name helper', () => {
	it('keeps only the inert retired task ID for old overrides and profile cleanup', () => {
		expect(modelTaskDefinition('nameGeneration')).toMatchObject({
			id: 'nameGeneration',
			label: 'Name candidates (retired)',
			role: 'classifier',
			owner: 'retired',
			trigger: 'explicit_tool',
			defaultEnabled: false,
			status: 'retired',
		});
		expect(activeModelTasks().map(task => task.id)).not.toContain('nameGeneration');
		// The surviving GM narration and classifier tasks remain active as controls.
		expect(activeModelTasks().map(task => task.id)).toContain('narrative');
		expect(activeModelTasks().map(task => task.id)).toContain('classifier');
		// The model-driven tool is no longer a registered agent tool.
		expect(agentToolSchema.options).not.toContain('generateNames');
	});

	it('removes the helper prompt, parser and registrations while keeping shared deterministic validation', () => {
		for (const name of ['nameRequestSchema', 'parseNameCandidates', 'NAME_RULES', 'nameCandidatePoolSize', 'selectNameCandidates']) {
			expect(Object.hasOwn(generatedNames, name)).toBe(false);
		}
		for (const name of ['nameKey', 'givenName', 'takenNames', 'oneLetterApart', 'nameRuleProblem'] as const) {
			expect(typeof generatedNames[name]).toBe('function');
		}
		const offenders = sourceFiles(path.join(root, 'src'))
			.filter(file => path.relative(root, file) !== path.join('src', 'lib', 'contracts', 'modelTasks.ts'))
			.filter(file => /nameGeneration|turn\.generate_names|selectNameCandidates|parseNameCandidates|nameCandidatePoolSize|NAME_RULES|Use generateNames|Generated names are candidates only/.test(fs.readFileSync(file, 'utf8')))
			.map(file => path.relative(root, file));
		expect(offenders).toEqual([]);
	});
});
