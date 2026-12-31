import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryEngineCacheRepository } from '$lib/server/engine/cache';
import { buildCuratedWikiAnchors } from './turnContext';
import { buildSceneLoreQuery, loadCuratedWikiGraphContext, loadServerWikiContextWithCache, parseCuratedFrontmatter } from './wikiContext';

const roots: string[] = [];
async function fixture(files: Record<string, string>): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mtherios-curated-'));
	roots.push(root);
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(root, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, content, 'utf8');
	}
	return root;
}

function page(input: {
	title?: string;
	storyId?: string;
	visibility?: string;
	revision?: number;
	sourceIds?: string[];
	links?: string[];
	status?: string;
	body?: string;
	extra?: string;
}): string {
	const lines = [
		'---',
		`title: ${JSON.stringify(input.title ?? 'Untitled')}`,
		'type: "synthesis"',
		`visibility: ${JSON.stringify(input.visibility ?? 'gm')}`,
		`storyId: ${JSON.stringify(input.storyId ?? 'story_test')}`,
		`sourceIds: ${JSON.stringify(input.sourceIds ?? [])}`,
		`links: ${JSON.stringify(input.links ?? [])}`,
		`revision: ${JSON.stringify(input.revision ?? 4)}`,
		...(input.status ? [`status: ${JSON.stringify(input.status)}`] : []),
		...(input.extra ? [input.extra] : []),
		'---',
	];
	return [...lines, '', `# ${input.title ?? 'Untitled'}`, '', input.body ?? ''].join('\n');
}

const baseFiles = {
	'curated/actor.md': page({
		title: 'Mara dossier', sourceIds: ['mara'],
		links: ['curated/linked.md', 'curated/chain1.md', 'curated/private.md', '../outside.md', '/etc/passwd', 'https://example.test/a.md'],
		body: 'Mara guards the quay gate and carries the brass key. Exact quote: "The tide turns at midnight."',
	}),
	'curated/location.md': page({
		title: 'Fish Market Quay', sourceIds: ['quay'], revision: 5, body: 'The fish market quay smells of salt and rope.',
	}),
	'curated/direct.md': page({
		title: 'Obsidian Seal', sourceIds: ['seal'], body: 'The obsidian seal is warm to the touch.',
	}),
	'curated/linked.md': page({
		title: 'Harbor Seal', sourceIds: ['mara'], revision: 3,
		body: 'The harbor seal opens the sea gate for the watch.',
	}),
	'curated/backlink.md': page({
		title: 'Quay watch', sourceIds: [], links: ['curated/actor.md'], revision: 4,
		body: 'Watch notes about the quay gate and Mara.',
	}),
	'curated/chain1.md': page({
		title: 'Chain one', sourceIds: [], links: ['curated/chain2.md'], body: 'CHAIN_ONE_DETAIL.',
	}),
	'curated/chain2.md': page({
		title: 'Chain two', sourceIds: [], links: ['curated/chain3.md'], body: 'CHAIN_TWO_DETAIL.',
	}),
	'curated/chain3.md': page({
		title: 'Chain three', sourceIds: [], body: 'CHAIN_THREE_DETAIL.',
	}),
	'curated/superseded.md': page({
		title: 'Old Mara note', sourceIds: ['mara'], status: 'superseded', body: 'OLD_SUPERSEDED_DETAIL',
	}),
	'curated/private.md': page({
		title: 'Private actor page', visibility: 'actor', sourceIds: ['mara'], body: 'PRIVATE_ACTOR_DETAIL',
	}),
	'curated/cross.md': page({
		title: 'Other story page', storyId: 'other_story', sourceIds: ['mara'], body: 'CROSS_STORY_DETAIL',
	}),
	'curated/future.md': page({
		title: 'Future revision', sourceIds: ['mara'], revision: 99, body: 'FUTURE_REVISION_DETAIL',
	}),
	'curated/excluded-source.md': page({
		title: 'Retired source page', sourceIds: ['old_entry'], body: 'EXCLUDED_SOURCE_DETAIL',
	}),
	'curated/query-fallback.md': page({
		title: 'Harbor customs', sourceIds: [], body: 'Customs officials inspect ships and tally harbor fees.',
	}),
	'curated/atlas.md': page({
		title: 'Atlas', sourceIds: [], links: ['curated/actor.md', 'curated/linked.md'], body: 'ATLAS_HUB_DETAIL',
	}),
	'curated/huge.md': page({
		title: 'Capped page', sourceIds: [], body: 'C'.repeat(5000),
	}),
	'outside.md': page({ title: 'Outside', sourceIds: ['mara'], body: 'OUTSIDE_DETAIL' }),
};

afterEach(async () => {
	await Promise.all(roots.splice(0).map(async (root) => {
		clearStoryMarkdownCache(root);
		await fs.rm(root, { recursive: true, force: true });
	}));
});

import { clearStoryMarkdownCache, getStoryMarkdownCacheStats } from '../../../../scripts/wiki-core/lib/markdownCache.mjs';
import { heldPages } from './continuityWindow';
describe('graph-first curated synthesis retrieval', () => {
 it('keeps a scoped wiki lead ahead of optional broad lore without evicting scene continuity', () => {
  const pages = ['locationLore','wiki','sceneContinuity'].map(id => ({id:id as 'locationLore'|'wiki'|'sceneContinuity',text:'the '.repeat(50)}));
  expect(heldPages(pages,110,'answer')).toEqual(['locationLore']);
  expect(heldPages(pages,55,'answer')).not.toContain('sceneContinuity');
 });
 it('counts only pages with evidence actually rendered inside the compact budget', async () => {
  const vaultPath = await fixture(Object.fromEntries([1,2,3,4,5].map(i=>[`curated/note${i}.md`,page({title:`Record ${i}`, sourceIds:['mara'], body:`Evidence ${i} `+'detail '.repeat(60)})])));
  const result = await loadCuratedWikiGraphContext({storyId:'story_test',vaultPath,query:'Mara',anchors:{selectedActorIds:['mara']},maxChars:900});
  expect(result.contextMarkdown.length).toBeLessThanOrEqual(900);
  expect(result.pageCount).toBeGreaterThan(0);
  expect(result.contextMarkdown.match(/Evidence \d/g)?.length).toBe(result.pageCount);
  for(const p of result.pages) expect(result.contextMarkdown).toContain(p.path);
 });
	it('anchors to selected actors, location and direct entities, then follows local links/backlinks before text fallback', async () => {
		const vaultPath = await fixture(baseFiles);
		const result = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'harbor customs', storyRevision: 5,
			anchors: { selectedActorIds: ['mara'], locationId: 'quay', directEntityIds: ['seal'] },
			excludedSourceIds: ['old_entry'], maxChars: 8000, pageChars: 1000, followDepth: 1,
		});
		const paths = result.pages.map((item) => item.path);
		expect(result.hasCorpus).toBe(true);
		expect(paths.slice(0, 4)).toEqual(expect.arrayContaining([
			'curated/actor.md', 'curated/location.md', 'curated/direct.md', 'curated/linked.md',
		]));
		expect(paths).toContain('curated/backlink.md');
		expect(paths).toContain('curated/query-fallback.md');
		expect(paths.indexOf('curated/linked.md')).toBeLessThan(paths.indexOf('curated/query-fallback.md'));
		expect(paths).not.toContain('curated/chain2.md');
		expect(paths).not.toContain('curated/superseded.md');
		expect(paths).not.toContain('curated/private.md');
		expect(paths).not.toContain('curated/cross.md');
		expect(paths).not.toContain('curated/future.md');
		expect(paths).not.toContain('curated/excluded-source.md');
		expect(paths).not.toContain('curated/atlas.md');
		expect(paths).not.toContain('outside.md');
		expect(result.contextMarkdown).toContain('not authoritative');
		expect(result.contextMarkdown).toContain('The tide turns at midnight.');
		expect(result.contextMarkdown).not.toContain('OLD_SUPERSEDED_DETAIL');
		expect(result.contextMarkdown).not.toContain('PRIVATE_ACTOR_DETAIL');
		expect(result.contextMarkdown).not.toContain('CROSS_STORY_DETAIL');
		expect(result.contextMarkdown).not.toContain('FUTURE_REVISION_DETAIL');
		expect(result.contextMarkdown).not.toContain('EXCLUDED_SOURCE_DETAIL');
		expect(result.contextMarkdown).not.toContain('OUTSIDE_DETAIL');
		expect(result.citations).toHaveLength(result.pageCount);
		expect(result.pages.every((item) => item.path.startsWith('curated/'))).toBe(true);
	});

	it('uses lexical text fallback when no anchor matches and respects depth and size bounds', async () => {
		const vaultPath = await fixture(baseFiles);
		const textOnly = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'harbor customs', storyRevision: 5,
			anchors: {}, maxChars: 2000, pageChars: 300, followDepth: 1,
		});
		expect(textOnly.pages[0].path).toBe('curated/query-fallback.md');
		expect(textOnly.contextMarkdown.length).toBeLessThanOrEqual(2000);
		expect(textOnly.pages.every((item) => item.path !== 'curated/actor.md')).toBe(true);

		const anchored = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'unmatchedtoken', storyRevision: 5,
			anchors: { selectedActorIds: ['mara'] }, maxChars: 4000, pageChars: 1000, followDepth: 1,
		});
		expect(anchored.contextMarkdown.length).toBeLessThanOrEqual(4000);
		expect(anchored.pages.some((item) => item.path === 'curated/chain1.md')).toBe(true);
		expect(anchored.pages.some((item) => item.path === 'curated/chain2.md')).toBe(false);
		const deep = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'unmatchedtoken', storyRevision: 5,
			anchors: { selectedActorIds: ['mara'] }, maxChars: 8000, pageChars: 1000, followDepth: 2,
		});
		expect(deep.pages.some((item) => item.path === 'curated/chain2.md')).toBe(true);
		expect(deep.pages.some((item) => item.path === 'curated/chain3.md')).toBe(false);
	});


	it('follows curator-style local wikilinks and applies serverVersion freshness', async () => {
		const vaultPath = await fixture({
			'curated/atlas.md': page({
				title: 'Atlas', sourceIds: ['mara', 'event_1'],
				body: '- [[curated/notes--event_1|Notes · Event]]',
			}),
			'curated/notes--event_1.md': page({
				title: 'Notes · Event', sourceIds: ['event_1'], revision: 1,
				extra: 'serverVersion: 5', body: 'Curator note with [[curated/future--event_1|Future]].',
			}),
			'curated/future--event_1.md': page({
				title: 'Future note', sourceIds: ['event_1'], revision: 1,
				extra: 'serverVersion: 99', body: 'FUTURE_SERVER_VERSION_DETAIL',
			}),
			'curated/mara.md': page({
				title: 'Notes · Mara', sourceIds: ['mara'], links: [], revision: 2,
				extra: 'serverVersion: 5', body: 'Mara links [[curated/notes--event_1|Notes · Event]].',
			}),
		});
		const result = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'mara', storyRevision: 5,
			anchors: { selectedActorIds: ['mara'] }, maxChars: 8000, followDepth: 1,
		});
		const paths = result.pages.map((item) => item.path);
		expect(paths).toContain('curated/mara.md');
		expect(paths).toContain('curated/notes--event_1.md');
		expect(paths).not.toContain('curated/future--event_1.md');
		expect(paths).not.toContain('curated/atlas.md');
		expect(result.contextMarkdown).not.toContain('FUTURE_SERVER_VERSION_DETAIL');
	});

	it('builds anchors from Decisions-selected scene actors, location and direct entities', () => {
		const anchors = buildCuratedWikiAnchors({
			ctx: {
				story: { currentLocationId: 'quay', settings: { playerEntityId: 'pc' } } as never,
				sceneLocationId: 'quay', sceneActorId: null,
				entities: [
					{ id: 'mara', name: 'Mara', type: 'character', state: { aliases: ['Captain Vey'] } },
					{ id: 'seal', name: 'Obsidian Seal', type: 'item', state: {} },
					{ id: 'quay', name: 'Quay', type: 'location', state: {} },
				] as never,
			},
			request: { playerText: 'I ask Captain Vey about the Obsidian Seal.', clientContext: { presentNpcIds: ['fallback'], sceneEntityIds: [], threadIds: [] } },
			frame: { view: { cards: [{ id: 'mara' }], focus: { addressed: ['mara'], mentioned: ['seal'], locationId: 'quay' } } },
		});
		expect(anchors.selectedActorIds).toEqual(expect.arrayContaining(['mara', 'pc', 'fallback']));
		expect(anchors.selectedActorIds).not.toContain('seal');
		expect(anchors.directEntityIds).toContain('seal');
		expect(anchors.locationId).toBe('quay');
	});

	it('passes the player action and scene setting to the graph scorer through one query', () => {
		const ctx = {
			story: { currentLocationId: 'palace' },
			sceneLocationId: 'palace',
			entities: [{ id: 'palace', name: 'The Palace' }],
			locationLore: { chain: [{ name: 'The Palace' }] },
		} as never;
		const action = 'I ask the castellan.\nScene setting: pretend\nWhere is the stolen ledger?';
		expect(buildSceneLoreQuery(ctx, action)).toEqual({ action, setting: 'The Palace', query: `${action}\nScene setting: The Palace` });
	});

	it.each([10, 100, 500, 1000])('recalls a buried promise after %i chronicle entries within a fixed budget', async count => {
		const history = 'The night watch reports another quiet patrol.\n'.repeat(count);
		const vaultPath = await fixture({
			'curated/watch.md': page({ title: 'Watch', sourceIds: ['gate'], body: 'The gate stands open.' }),
			'curated/record.md': page({ title: 'Archive', sourceIds: ['scribe'], body:
				history + 'The moonstone pledge binds the ferryman to return at dawn.\n' + history }),
		});
		const action = 'I invoke the moonstone pledge';
		const result = await loadCuratedWikiGraphContext({ storyId: 'story_test', vaultPath, query: action,
			anchors: { locationId: 'gate', topic: { action, setting: 'Gate' } }, pageLimit: 1, pageChars: 300, maxChars: 800 });
		expect(result.contextMarkdown).toContain('Source: curated/record.md');
		expect(result.contextMarkdown).toContain('moonstone pledge binds the ferryman to return at dawn');
		expect(result.contextMarkdown.length).toBeLessThanOrEqual(800);
	});

	it('does not mistake unrelated word fragments for a past commitment', async () => {
		const vaultPath = await fixture({
			'curated/false.md': page({ title: 'Inventory', sourceIds: ['stock'], revision: 9, body: 'The sealant and the boarding pass.' }),
			'curated/real.md': page({ title: 'Archive', sourceIds: ['clerk'], body: 'The seal was returned to the board.' }),
		});
		const action = 'board seal';
		const result = await loadCuratedWikiGraphContext({ storyId: 'story_test', vaultPath, query: action,
			anchors: { topic: { action, setting: '' } }, pageLimit: 1 });
		expect(result.contextMarkdown).toContain('curated/real.md');
	});

	it('ranks new-subject action evidence ahead of same-location pages and includes relevant neighbors deterministically', async () => {
		const vaultPath = await fixture({
			'curated/palace.md': page({
				title: 'The Palace', sourceIds: ['palace'], revision: 6,
				body: 'The palace has marble halls and a silent throne room. PALACE_ONLY_DETAIL',
			}),
			'curated/palace-gardens.md': page({
				title: 'Palace Gardens', sourceIds: ['palace'], revision: 5,
				body: 'The palace gardens stay quiet behind high walls. GARDEN_ONLY_DETAIL',
			}),
			'curated/ledger.md': page({
				title: 'Stolen Ledger', sourceIds: ['ledger'], revision: 3, links: ['curated/clerk.md'],
				body: 'The stolen ledger records bribes paid at the palace. LEDGER_FACT_DETAIL',
			}),
			'curated/clerk.md': page({
				title: 'Customs Clerk', sourceIds: ['ledger'], revision: 2,
				body: 'A clerk remembers who carried the bribe and keeps the wax seal. CLERK_NEIGHBOR_DETAIL',
			}),
		});
		const load = () => loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath,
			query: 'I ask the castellan about the stolen ledger.\nScene setting: The Palace',
			storyRevision: 6,
			anchors: { selectedActorIds: ['player'], locationId: 'palace', topic: { action: 'I ask the castellan about the stolen ledger.', setting: 'The Palace' } },
			maxChars: 8000, pageChars: 1000, followDepth: 1,
		});
		const first = await load();
		const second = await load();
		const paths = first.pages.map((item) => item.path);
		expect(paths.indexOf('curated/ledger.md')).toBeGreaterThanOrEqual(0);
		expect(paths.indexOf('curated/ledger.md')).toBeLessThan(paths.indexOf('curated/palace.md'));
		expect(paths).toContain('curated/clerk.md');
		expect(first.contextMarkdown).toContain('LEDGER_FACT_DETAIL');
		expect(first.contextMarkdown).toContain('CLERK_NEIGHBOR_DETAIL');
		expect(first.pages.map((item) => item.path)).toEqual(second.pages.map((item) => item.path));
	});

	it('diversifies action evidence across source clusters when the page budget is tight', async () => {
		const vaultPath = await fixture({
			'curated/ledger-a.md': page({
				title: 'Stolen Ledger', sourceIds: ['ledger'], body: 'LEDGER_A_DETAIL',
			}),
			'curated/ledger-b.md': page({
				title: 'Ledger Notes', sourceIds: ['ledger'], body: 'LEDGER_B_DETAIL',
			}),
			'curated/ledger-c.md': page({
				title: 'Ledger Copy', sourceIds: ['ledger'], body: 'LEDGER_C_DETAIL',
			}),
			'curated/witness.md': page({
				title: 'Witness Report', sourceIds: ['witness'],
				body: 'The witness described the stolen ledger. WITNESS_DETAIL',
			}),
		});
		const result = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath,
			query: 'I ask about the stolen ledger.\nScene setting: The Palace',
			storyRevision: 6,
			anchors: { locationId: 'palace', topic: { action: 'I ask about the stolen ledger.', setting: 'The Palace' } }, maxChars: 8000, pageChars: 1000, pageLimit: 3,
		});
		expect(result.pages.map((item) => item.path)).toContain('curated/witness.md');
		expect(result.pageCount).toBeLessThanOrEqual(3);
	});

	it('keeps bounded excerpts from later long linked pages when the budget has room', async () => {
		const vaultPath = await fixture({
			'curated/first.md': page({
				title: 'First Long Record', sourceIds: ['mara'], links: ['curated/second.md'],
				body: `FIRST_LONG_START ${'alpha '.repeat(700)} FIRST_LONG_END`,
			}),
			'curated/second.md': page({
				title: 'Second Long Record', sourceIds: ['mara'],
				body: `SECOND_LONG_START ${'beta '.repeat(700)} SECOND_LONG_END`,
			}),
		});
		const result = await loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'Mara', storyRevision: 6,
			anchors: { selectedActorIds: ['mara'] }, maxChars: 8000, pageChars: 2400, followDepth: 1,
		});
		const paths = result.pages.map((item) => item.path);
		expect(paths).toEqual(['curated/first.md', 'curated/second.md']);
		expect(result.contextMarkdown).toContain('FIRST_LONG_START');
		expect(result.contextMarkdown).toContain('SECOND_LONG_START');
		expect(result.contextMarkdown).toContain('[truncated]');
		expect(result.contextMarkdown.length).toBeLessThanOrEqual(8000);
		expect(result.citations).toHaveLength(2);
	});

	it('parses JSON-string frontmatter values and retains exact body text', async () => {
		const parsed = parseCuratedFrontmatter(page({ title: 'Quoted', sourceIds: ['a'], body: 'Line one\nLine two' }));
		expect(parsed.meta.visibility).toBe('gm');
		expect(parsed.meta.sourceIds).toEqual(['a']);
		expect(parsed.body).toContain('Line one\nLine two');
	});

	it('uses curated graph pages through the cached server loader without legacy/Qdrant context loading', async () => {
		const vaultPath = await fixture(baseFiles);
		let legacyLoaded = false;
		const result = await loadServerWikiContextWithCache('story_test', 'harbor customs', {
			repository: createMemoryEngineCacheRepository(),
			vaultPath, storyRevision: 5, curatedOnly: true,
			graphAnchors: { selectedActorIds: ['mara'], locationId: 'quay', directEntityIds: ['seal'] },
			loadContext: async () => {
				legacyLoaded = true;
				throw new Error('legacy context/wiki embedding should not run');
			},
		});
		expect(legacyLoaded).toBe(false);
		expect(result.curatedGraph).toBe(true);
		expect(result.pageCount).toBeGreaterThan(0);
		expect(result.markdown).toContain('Mara guards the quay gate');
		expect(result.markdown).toContain('not authoritative');
		expect(result.sourcePaths.every((sourcePath) => sourcePath.startsWith('curated/'))).toBe(true);
	});

	it('reuses a curated-only shared cache and invalidates manual edits, deletion and replacement without privacy leaks', async () => {
		const vaultPath = await fixture({
			'curated/mara.md': page({ title: 'Mara', sourceIds: ['mara'], body: 'AAA_DETAIL' }),
			'wiki/outside.md': page({ title: 'Outside', sourceIds: ['mara'], body: 'OUTSIDE_DETAIL' }),
		});
		clearStoryMarkdownCache(vaultPath);
		const load = () => loadCuratedWikiGraphContext({
			storyId: 'story_test', vaultPath, query: 'Mara',
			anchors: { selectedActorIds: ['mara'] }, maxChars: 2000,
		});
		const first = await load();
		expect(first.contextMarkdown).toContain('AAA_DETAIL');
		expect(first.contextMarkdown).not.toContain('OUTSIDE_DETAIL');
		const firstStats = getStoryMarkdownCacheStats(vaultPath);
		expect(firstStats.entries).toBe(1);

		await fs.writeFile(path.join(vaultPath, 'curated', 'mara.md'), page({
			title: 'Mara', sourceIds: ['mara'], body: 'BBB_DETAIL',
		}), 'utf8');
		const edited = await load();
		expect(edited.contextMarkdown).toContain('BBB_DETAIL');
		expect(edited.contextMarkdown).not.toContain('AAA_DETAIL');

		await fs.rm(path.join(vaultPath, 'curated', 'mara.md'));
		const deleted = await load();
		expect(deleted.pageCount).toBe(0);
		expect(getStoryMarkdownCacheStats(vaultPath).entries).toBe(0);

		const replacement = path.join(vaultPath, 'curated', 'mara.next');
		await fs.writeFile(replacement, page({ title: 'Mara Replaced', sourceIds: ['mara'], body: 'CCC_DETAIL' }), 'utf8');
		await fs.rename(replacement, path.join(vaultPath, 'curated', 'mara.md'));
		const replaced = await load();
		expect(replaced.contextMarkdown).toContain('CCC_DETAIL');
		expect(replaced.citations[0]).toContain('Mara Replaced');
		expect(getStoryMarkdownCacheStats(vaultPath).entries).toBe(1);
	});
});
