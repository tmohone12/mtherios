import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (relativePath: string) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('System page background jobs retirement', () => {
	it('removes the Background jobs section, its helpers and the Jobs link', () => {
		expect(fs.existsSync(path.join(root, 'src/lib/components/system/failureGroups.ts'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'src/lib/components/system/failureGroups.test.ts'))).toBe(false);
		const panel = read('src/lib/components/system/SystemPanel.svelte');
		for (const removed of [
			'Background jobs',
			'Open jobs',
			'failureGroups',
			'groupFailures',
			'jobTiles',
			'openJobs',
			'loadTitles',
			'listBackendStories',
			"section: 'jobs'",
			'group-open',
			'failure-group',
		]) {
			expect(panel, removed).not.toContain(removed);
		}
	});

	it('keeps server health, wiki repair, prompt cache and data location', () => {
		const panel = read('src/lib/components/system/SystemPanel.svelte');
		expect(panel).toContain('systemHealth.refresh()');
		expect(panel).toContain('repairWiki');
		expect(panel).toContain('Repair wiki now');
		expect(panel).toContain('Knowledge index');
		expect(panel).toContain('Prompt cache');
		expect(panel).toContain('Data location');
		expect(panel).not.toMatch(/qdrant/i);
	});
});
