import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { activeModelTasks, modelTaskDefinition } from '$lib/contracts/modelTasks';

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

describe('retired standalone Lore Master synthesis', () => {
	it('keeps only the inert retired task ID for old imports and profile cleanup', () => {
		expect(modelTaskDefinition('smallBrain')).toMatchObject({
			id: 'smallBrain',
			label: 'Lore Master research (retired)',
			owner: 'retired',
			trigger: 'explicit_tool',
			defaultEnabled: false,
			status: 'retired',
		});
		expect(activeModelTasks().map(task => task.id)).not.toContain('smallBrain');
		// The surviving GM narration task remains active as the control.
		expect(activeModelTasks().map(task => task.id)).toContain('narrative');
	});

	it('removes the old endpoint, engine and schemas and leaves no runtime caller or provider path', () => {
		for (const relative of [
			'src/routes/api/small-brain/run/+server.ts',
			'src/routes/api/small-brain',
			'src/lib/server/engine/smallBrain.ts',
			'src/lib/services/ai/sdk/schemas/smallBrain.ts',
			'src/lib/server/engine/smallBrain.test.ts',
			'src/lib/services/ai/sdk/schemas/__tests__/smallBrain.test.ts',
		]) {
			expect(fs.existsSync(path.join(root, relative))).toBe(false);
		}

		const offenders = sourceFiles(path.join(root, 'src'))
			.filter(file => path.relative(root, file) !== path.join('src', 'lib', 'contracts', 'modelTasks.ts'))
			.filter(file => /smallBrain|small-brain|Lore Master/i.test(fs.readFileSync(file, 'utf8')))
			.map(file => path.relative(root, file));
		expect(offenders).toEqual([]);
	});
});
