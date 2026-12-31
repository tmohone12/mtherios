import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearStoryMarkdownCache } from '../../../../scripts/wiki-core/lib/markdownCache.mjs';
import { loadPovWikiContext, povWikiExcludedSourceIds } from './wikiContext';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map(async (root) => {
		clearStoryMarkdownCache(root);
		await fs.rm(root, { recursive: true, force: true });
	}));
});

type PageInput = {
	storyId?: string;
	entityId: string;
	type?: string;
	title: string;
	aliases?: string[];
	status?: string;
	visibility?: string;
	sourceRefs?: string[];
	body?: string;
	extra?: string[];
};

function entityPage(input: PageInput): string {
	return [
		'---',
		`storyId: ${JSON.stringify(input.storyId ?? 'story_test')}`,
		`entityId: ${JSON.stringify(input.entityId)}`,
		`id: ${JSON.stringify(input.entityId)}`,
		`type: ${JSON.stringify(input.type ?? 'character')}`,
		`canonical_name: ${JSON.stringify(input.title)}`,
		`title: ${JSON.stringify(input.title)}`,
		`name: ${JSON.stringify(input.title)}`,
		`aliases: ${JSON.stringify(input.aliases ?? [])}`,
		`status: ${JSON.stringify(input.status ?? 'active')}`,
		`visibility: ${JSON.stringify(input.visibility ?? 'public')}`,
		`source_refs: ${JSON.stringify(input.sourceRefs ?? [])}`,
		...(input.extra ?? []),
		'---',
		'',
		`# ${input.title}`,
		'',
		input.body ?? '',
	].join('\n');
}

async function fixture(files: Record<string, string>): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mtherios-pov-wiki-'));
	roots.push(root);
	for (const [relative, content] of Object.entries(files)) {
		const absolute = path.join(root, relative);
		await fs.mkdir(path.dirname(absolute), { recursive: true });
		await fs.writeFile(absolute, content, 'utf8');
	}
	return root;
}

describe('actor-scoped public POV wiki context', () => {
	it('uses vetted story-scoped public pages linked to the viewpoint and strips private sections and GM synthesis', async () => {
		const vaultPath = await fixture({
			'wiki/characters/mara--char_mara.md': entityPage({
				entityId: 'char_mara', title: 'Mara Vey', visibility: 'player_known', sourceRefs: ['entry_public'],
				body: [
					'## Description',
					'',
					'Mara guards the [[Korrin|Korrin Vale]] at the [[Quay]].',
					'',
					'## Profile',
					'MARA_PROFILE_SECRET',
					'',
					'## Beliefs Held',
					'MARA_BELIEF_SECRET',
					'',
					'## Canon State',
					'MARA_STATE_SECRET',
				].join('\n'),
			}),
			'wiki/characters/korrin--char_korrin.md': entityPage({
				entityId: 'char_korrin', title: 'Korrin Vale', aliases: ['Korrin'], sourceRefs: ['entry_public'],
				body: '## Description\n\nKorrin Vale keeps the harbor ledger.',
			}),
			'wiki/locations/quay--loc_quay.md': entityPage({
				entityId: 'loc_quay', type: 'location', title: 'Quay', sourceRefs: ['entry_public'],
				body: '## Description\n\nThe Quay is a fog-bound dock.',
			}),
			'wiki/characters/primary--char_primary.md': entityPage({
				entityId: 'char_primary', title: 'Primary', visibility: 'player_known',
				body: '## Description\n\nPRIMARY_PRIVATE_DETAIL',
			}),
			'wiki/characters/secret--char_secret.md': entityPage({
				entityId: 'char_secret', title: 'Secret', visibility: 'secret',
				body: '## Description\n\nSECRET_DETAIL',
			}),
			'wiki/characters/withdrawn--char_withdrawn.md': entityPage({
				entityId: 'char_withdrawn', title: 'Withdrawn', extra: ['withdrawn: true'],
				body: '## Description\n\nWITHDRAWN_DETAIL',
			}),
			'wiki/characters/retracted--char_retracted.md': entityPage({
				entityId: 'char_retracted', title: 'Retracted', sourceRefs: ['entry_retracted'],
				body: '## Description\n\nRETRACTED_DETAIL',
			}),
			'wiki/characters/otherpov--char_otherpov.md': entityPage({
				entityId: 'char_otherpov', title: 'Other POV', sourceRefs: ['pov_other'],
				body: '## Description\n\nOTHER_POV_DETAIL',
			}),
			'wiki/characters/cross--char_cross.md': entityPage({
				storyId: 'other_story', entityId: 'char_cross', title: 'Cross Story',
				body: '## Description\n\nCROSS_STORY_DETAIL',
			}),
			'wiki/characters/future--char_future.md': entityPage({
				entityId: 'char_future', title: 'Future', extra: ['serverVersion: 99'],
				body: '## Description\n\nFUTURE_REVISION_DETAIL',
			}),
			'wiki/characters/expired--char_expired.md': entityPage({
				entityId: 'char_expired', title: 'Expired', extra: ['validToRevision: 4'],
				body: '## Description\n\nEXPIRED_REVISION_DETAIL',
			}),
			'wiki/characters/unlinked--char_unlinked.md': entityPage({
				entityId: 'char_unlinked', title: 'Unlinked',
				body: '## Description\n\nUNLINKED_DETAIL',
			}),
			'curated/atlas.md': entityPage({
				entityId: 'atlas', type: 'synthesis', title: 'Atlas', visibility: 'public',
				body: '## Description\n\nCURATED_SYNTHESIS_DETAIL',
			}),
		});
		const result = await loadPovWikiContext({
			storyId: 'story_test', actorId: 'char_mara', actorName: 'Mara Vey', vaultPath,
			storyRevision: 5, excludedSourceIds: ['entry_retracted', 'pov_other'], maxChars: 4000,
		});
		expect(result.markdown).toContain('Mara guards the Korrin Vale at the Quay.');
		expect(result.markdown).toContain('Korrin Vale keeps the harbor ledger.');
		expect(result.markdown).toContain('The Quay is a fog-bound dock.');
		expect(result.markdown).toMatch(/\[\[[^\]]+\]\]/);
		for (const forbidden of [
			'MARA_PROFILE_SECRET', 'MARA_BELIEF_SECRET', 'MARA_STATE_SECRET', 'PRIMARY_PRIVATE_DETAIL',
			'SECRET_DETAIL', 'WITHDRAWN_DETAIL', 'RETRACTED_DETAIL', 'OTHER_POV_DETAIL', 'CROSS_STORY_DETAIL',
			'FUTURE_REVISION_DETAIL', 'EXPIRED_REVISION_DETAIL', 'UNLINKED_DETAIL', 'CURATED_SYNTHESIS_DETAIL',
		]) {
			expect(result.markdown).not.toContain(forbidden);
		}
		expect(result.sourcePaths.every((sourcePath) => sourcePath.startsWith('wiki/'))).toBe(true);
		expect(result.citations).toHaveLength(result.pageCount);
		expect(result.pageCount).toBeGreaterThanOrEqual(3);
	});

	it('projects public entity summaries linked to the resolved viewpoint when no vault is available', async () => {
		const result = await loadPovWikiContext({
			storyId: 'story_test', actorId: 'char_mara', actorName: 'Mara Vey', storyRevision: 5,
			excludedSourceIds: ['entry_retracted'], maxChars: 1200,
			entities: [
				{ id: 'char_mara', storyId: 'story_test', type: 'character', name: 'Mara Vey', status: 'active',
					visibility: 'player_known', description: 'Mara trusts Korrin and sails the Quay.',
					sourceEntryIds: ['entry_public'], state: {}, metadata: {} },
				{ id: 'char_korrin', storyId: 'story_test', type: 'character', name: 'Korrin Vale', status: 'active',
					visibility: 'public', description: 'Korrin Vale keeps the harbor ledger.',
					sourceEntryIds: ['entry_public'], state: {}, metadata: {} },
				{ id: 'loc_quay', storyId: 'story_test', type: 'location', name: 'Quay', status: 'active',
					visibility: 'public', description: 'A fog-bound quay.', sourceEntryIds: ['entry_public'], state: {}, metadata: {} },
				{ id: 'char_stale', storyId: 'story_test', type: 'character', name: 'Stale', status: 'active',
					visibility: 'public', description: 'STALE_CTX_DETAIL', sourceEntryIds: ['entry_retracted'], state: {}, metadata: {} },
				{ id: 'char_private', storyId: 'story_test', type: 'character', name: 'Private', status: 'active',
					visibility: 'player_known', description: 'PRIVATE_CTX_DETAIL', state: {}, metadata: {} },
				{ id: 'char_withdrawn', storyId: 'story_test', type: 'character', name: 'Withdrawn', status: 'active',
					visibility: 'public', description: 'WITHDRAWN_CTX_DETAIL', state: {}, metadata: { withdrawn: true } },
				{ id: 'char_unlinked', storyId: 'story_test', type: 'character', name: 'Unlinked', status: 'active',
					visibility: 'public', description: 'UNLINKED_CTX_DETAIL', state: {}, metadata: {} },
			],
		});
		expect(result.markdown).toContain('Mara trusts Korrin and sails the Quay.');
		expect(result.markdown).toContain('Korrin Vale keeps the harbor ledger.');
		expect(result.markdown).toContain('A fog-bound quay.');
		expect(result.markdown).toMatch(/\[\[[^\]]+\]\]/);
		expect(result.markdown.length).toBeLessThanOrEqual(1200);
		for (const forbidden of ['STALE_CTX_DETAIL', 'PRIVATE_CTX_DETAIL', 'WITHDRAWN_CTX_DETAIL', 'UNLINKED_CTX_DETAIL']) {
			expect(result.markdown).not.toContain(forbidden);
		}
	});

	it('includes a public page that links back to an unresolved-page viewpoint without including unrelated pages', async () => {
		const result = await loadPovWikiContext({
			storyId: 'story_test', actorId: 'char_mara', actorName: 'Mara Vey',
			entities: [
				{ id: 'loc_dock', storyId: 'story_test', type: 'location', name: 'Dock', status: 'active',
					visibility: 'public', description: 'The dockworkers answer to Mara Vey.', state: {}, metadata: {} },
				{ id: 'loc_far', storyId: 'story_test', type: 'location', name: 'Far Keep', status: 'active',
					visibility: 'public', description: 'An unrelated distant keep.', state: {}, metadata: {} },
			],
		});
		expect(result.markdown).toContain('The dockworkers answer to Mara Vey.');
		expect(result.markdown).not.toContain('An unrelated distant keep.');
	});

	it('bounds the rendered Markdown to the configured character budget', async () => {
		const result = await loadPovWikiContext({
			storyId: 'story_test', actorId: 'char_mara', actorName: 'Mara Vey', maxChars: 260,
			entities: [
				{ id: 'char_mara', storyId: 'story_test', type: 'character', name: 'Mara Vey', status: 'active',
					visibility: 'public', description: `Mara knows ${'Korrin '.repeat(40)}`, state: {}, metadata: {} },
				{ id: 'char_korrin', storyId: 'story_test', type: 'character', name: 'Korrin', status: 'active',
					visibility: 'public', description: 'Korrin keeps the ledger. '.repeat(30), state: {}, metadata: {} },
			],
		});
		expect(result.markdown.length).toBeLessThanOrEqual(260);
		expect(result.markdown).toContain('Mara Vey');
	});

	it('collects retracted, private primary and other-POV source ids while keeping public primary and own-POV evidence', () => {
		const excluded = povWikiExcludedSourceIds({
			actor: { id: 'char_mara', name: 'Mara Vey', aliases: ['Mara'] },
			retractedSourceIds: ['entry_retracted'],
			currentTurn: 5,
			recentEntries: [
				{ id: 'own_pov', type: 'narration', content: 'Mara watches.', metadata: { parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov' } },
				{ id: 'other_pov', type: 'narration', content: 'Korrin watches.', metadata: { parallelPov: { character: 'Korrin' }, narrativeMode: 'parallel_pov' } },
				{ id: 'open_pov', type: 'narration', content: 'Someone watches.', metadata: { parallelPov: { character: "GM's choice" }, narrativeMode: 'parallel_pov' } },
				{ id: 'primary_public', type: 'narration', content: 'The bell rings.', metadata: {} },
				{ id: 'primary_private', type: 'narration', content: 'A private thought.', metadata: { visibility: 'player_known' } },
				{ id: 'primary_think', type: 'narration', content: 'A thought.', metadata: { actionType: 'think' } },
				{ id: 'primary_retracted', type: 'narration', content: 'A withdrawn beat.', metadata: { retracted: true } },
			],
		});
		expect(excluded).toEqual(expect.arrayContaining([
			'entry_retracted', 'other_pov', 'open_pov', 'primary_private', 'primary_think', 'primary_retracted',
		]));
		expect(excluded).not.toContain('own_pov');
		expect(excluded).not.toContain('primary_public');
	});

	it('excludes private, hidden, sealed, secret, non-canon, visibility, secrecy and audience metadata recursively, including own-POV entries', () => {
		const excluded = povWikiExcludedSourceIds({
			actor: { id: 'char_mara', name: 'Mara Vey', aliases: ['Mara'] },
			currentTurn: 5,
			recentEntries: [
				{ id: 'own_public', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov',
					visibility: 'public', secrecy: 'public', audience: 'public',
				} },
				{ id: 'own_public_nested', type: 'narration', content: 'Mara watches.', metadata: {
					originalMetadata: { originalMetadata: { parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov', visibility: 'public' } },
				} },
				{ id: 'own_private', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov', private: true,
				} },
				{ id: 'own_hidden_nested', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov',
					originalMetadata: { originalMetadata: { hidden: true } },
				} },
				{ id: 'own_sealed', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov', sealed: true,
				} },
				{ id: 'own_secret', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov', secret: true,
				} },
				{ id: 'own_visibility_nested', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov',
					originalMetadata: { visibility: 'secret' },
				} },
				{ id: 'own_secrecy_nested', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov',
					originalMetadata: { originalMetadata: { secrecy: 'secret' } },
				} },
				{ id: 'own_audience', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov', audience: 'char_mara',
				} },
				{ id: 'own_noncanon_nested', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov',
					originalMetadata: { nonCanon: true },
				} },
				{ id: 'nested_other_pov', type: 'narration', content: 'Korrin watches.', metadata: {
					originalMetadata: { narrativeMode: 'parallel_pov', parallelPov: { character: 'Korrin' } },
				} },
				{ id: 'deep_nested_other_pov', type: 'narration', content: 'Korrin watches.', metadata: {
					originalMetadata: { originalMetadata: { actionType: 'pov', parallelPov: { character: 'Korrin' } } },
				} },
				{ id: 'mixed_nested_other', type: 'narration', content: 'Mara watches.', metadata: {
					parallelPov: { character: 'Mara' }, narrativeMode: 'parallel_pov',
					originalMetadata: { parallelPov: { character: 'Korrin' } },
				} },
				{ id: 'primary_public_flags', type: 'narration', content: 'The bell rings.', metadata: {
					visibility: 'public', secrecy: 'public', audience: 'public',
					originalMetadata: { visibility: 'public', secrecy: 'public', audience: 'public' },
				} },
				{ id: 'primary_visibility_nested', type: 'narration', content: 'A private thought.', metadata: {
					originalMetadata: { visibility: 'player_known' },
				} },
				{ id: 'primary_secrecy_nested', type: 'narration', content: 'A private thought.', metadata: {
					originalMetadata: { originalMetadata: { secrecy: 'known' } },
				} },
				{ id: 'primary_audience_array', type: 'narration', content: 'A private thought.', metadata: {
					audience: ['char_mara'],
				} },
				{ id: 'primary_private_nested', type: 'narration', content: 'A private thought.', metadata: {
					originalMetadata: { originalMetadata: { private: true } },
				} },
				{ id: 'primary_sealed', type: 'narration', content: 'A private thought.', metadata: { sealed: true } },
				{ id: 'primary_secret', type: 'narration', content: 'A private thought.', metadata: { secret: 'true' } },
				{ id: 'primary_noncanon_nested', type: 'narration', content: 'A private thought.', metadata: {
					originalMetadata: { originalMetadata: { nonCanon: true } },
				} },
			],
		});
		expect(excluded).not.toContain('own_public');
		expect(excluded).not.toContain('own_public_nested');
		expect(excluded).not.toContain('primary_public_flags');
		expect(excluded).toEqual(expect.arrayContaining([
			'own_private', 'own_hidden_nested', 'own_sealed', 'own_secret', 'own_visibility_nested',
			'own_secrecy_nested', 'own_audience', 'own_noncanon_nested',
			'nested_other_pov', 'deep_nested_other_pov', 'mixed_nested_other',
			'primary_visibility_nested', 'primary_secrecy_nested', 'primary_audience_array',
			'primary_private_nested', 'primary_sealed', 'primary_secret', 'primary_noncanon_nested',
		]));
	});

	it('rejects entity metadata privacy flags and nested originalMetadata while keeping public entities', async () => {
		const names = [
			['char_public', 'Alder Keep'],
			['char_sealed', 'Briar Keep'],
			['char_secret', 'Cinder Keep'],
			['char_hidden', 'Dover Keep'],
			['char_vis', 'Ember Keep'],
			['char_sec', 'Frost Keep'],
			['char_aud', 'Gale Keep'],
			['char_noncanon', 'Harbor Keep'],
			['char_private', 'Ivory Keep'],
		] as const;
		const result = await loadPovWikiContext({
			storyId: 'story_test', actorId: 'char_mara', actorName: 'Mara Vey', storyRevision: 5,
			excludedSourceIds: [], maxChars: 4000,
			entities: [
				{ id: 'char_mara', storyId: 'story_test', type: 'character', name: 'Mara Vey', status: 'active',
					visibility: 'player_known', description: `Mara trusts ${names.map(([, name]) => name).join(', ')}.`,
					sourceEntryIds: ['entry_public'], state: {}, metadata: {} },
				{ id: 'char_public', storyId: 'story_test', type: 'character', name: 'Alder Keep', status: 'active',
					visibility: 'public', description: 'PUBLIC_ENTITY_META_OK',
					sourceEntryIds: ['entry_public'], state: {},
					metadata: { visibility: 'public', secrecy: 'public', audience: 'public', originalMetadata: { visibility: 'public' } } },
				{ id: 'char_sealed', storyId: 'story_test', type: 'character', name: 'Briar Keep', status: 'active',
					visibility: 'public', description: 'SEALED_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { sealed: true } },
				{ id: 'char_secret', storyId: 'story_test', type: 'character', name: 'Cinder Keep', status: 'active',
					visibility: 'public', description: 'SECRET_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { secret: true } },
				{ id: 'char_hidden', storyId: 'story_test', type: 'character', name: 'Dover Keep', status: 'active',
					visibility: 'public', description: 'NESTED_HIDDEN_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {},
					metadata: { originalMetadata: { originalMetadata: { hidden: true } } } },
				{ id: 'char_vis', storyId: 'story_test', type: 'character', name: 'Ember Keep', status: 'active',
					visibility: 'public', description: 'NESTED_VISIBILITY_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { originalMetadata: { visibility: 'secret' } } },
				{ id: 'char_sec', storyId: 'story_test', type: 'character', name: 'Frost Keep', status: 'active',
					visibility: 'public', description: 'NESTED_SECRECY_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { originalMetadata: { originalMetadata: { secrecy: 'secret' } } } },
				{ id: 'char_aud', storyId: 'story_test', type: 'character', name: 'Gale Keep', status: 'active',
					visibility: 'public', description: 'AUDIENCE_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { audience: ['char_mara'] } },
				{ id: 'char_noncanon', storyId: 'story_test', type: 'character', name: 'Harbor Keep', status: 'active',
					visibility: 'public', description: 'NONCANON_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { originalMetadata: { nonCanon: true } } },
				{ id: 'char_private', storyId: 'story_test', type: 'character', name: 'Ivory Keep', status: 'active',
					visibility: 'public', description: 'PRIVATE_ENTITY_META_DETAIL',
					sourceEntryIds: ['entry_public'], state: {}, metadata: { originalMetadata: { private: true } } },
			],
		});
		expect(result.markdown).toContain('PUBLIC_ENTITY_META_OK');
		for (const forbidden of [
			'SEALED_ENTITY_META_DETAIL', 'SECRET_ENTITY_META_DETAIL', 'NESTED_HIDDEN_ENTITY_META_DETAIL',
			'NESTED_VISIBILITY_ENTITY_META_DETAIL', 'NESTED_SECRECY_ENTITY_META_DETAIL', 'AUDIENCE_ENTITY_META_DETAIL',
			'NONCANON_ENTITY_META_DETAIL', 'PRIVATE_ENTITY_META_DETAIL',
		]) {
			expect(result.markdown).not.toContain(forbidden);
		}
	});

	it('rejects vault page metadata privacy flags and nested originalMetadata while keeping public pages', async () => {
		const names = [
			['char_public', 'Alder Keep'],
			['char_sealed', 'Briar Keep'],
			['char_secret', 'Cinder Keep'],
			['char_hidden', 'Dover Keep'],
			['char_vis', 'Ember Keep'],
			['char_sec', 'Frost Keep'],
			['char_aud', 'Gale Keep'],
			['char_noncanon', 'Harbor Keep'],
			['char_private', 'Ivory Keep'],
		] as const;
		const page = (id: string, title: string, detail: string, extra: string[] = []) => entityPage({
			entityId: id, title, sourceRefs: ['entry_public'], extra,
			body: `## Description\n\n${detail} Mara trusts ${title}.`,
		});
		const vaultPath = await fixture({
			'wiki/characters/mara--char_mara.md': entityPage({
				entityId: 'char_mara', title: 'Mara Vey', visibility: 'player_known', sourceRefs: ['entry_public'],
				body: `## Description\n\nMara trusts ${names.map(([, name]) => name).join(', ')}.`,
			}),
			'wiki/characters/public--char_public.md': page('char_public', 'Alder Keep', 'PUBLIC_PAGE_META_OK',
				['secrecy: "public"', 'audience: "public"']),
			'wiki/characters/sealed--char_sealed.md': page('char_sealed', 'Briar Keep', 'SEALED_PAGE_META_DETAIL', ['sealed: true']),
			'wiki/characters/secret--char_secret.md': page('char_secret', 'Cinder Keep', 'SECRET_PAGE_META_DETAIL', ['secret: true']),
			'wiki/characters/hidden--char_hidden.md': page('char_hidden', 'Dover Keep', 'NESTED_HIDDEN_PAGE_META_DETAIL',
				['originalMetadata: {"originalMetadata":{"hidden":true}}']),
			'wiki/characters/vis--char_vis.md': page('char_vis', 'Ember Keep', 'NESTED_VISIBILITY_PAGE_META_DETAIL',
				['originalMetadata: {"visibility":"secret"}']),
			'wiki/characters/sec--char_sec.md': page('char_sec', 'Frost Keep', 'NESTED_SECRECY_PAGE_META_DETAIL',
				['originalMetadata: {"originalMetadata":{"secrecy":"secret"}}']),
			'wiki/characters/aud--char_aud.md': page('char_aud', 'Gale Keep', 'AUDIENCE_PAGE_META_DETAIL',
				['audience: ["char_mara"]']),
			'wiki/characters/noncanon--char_noncanon.md': page('char_noncanon', 'Harbor Keep', 'NONCANON_PAGE_META_DETAIL',
				['originalMetadata: {"nonCanon":true}']),
			'wiki/characters/private--char_private.md': page('char_private', 'Ivory Keep', 'PRIVATE_PAGE_META_DETAIL',
				['originalMetadata: {"private":true}']),
		});
		const result = await loadPovWikiContext({
			storyId: 'story_test', actorId: 'char_mara', actorName: 'Mara Vey', vaultPath,
			storyRevision: 5, excludedSourceIds: [], maxChars: 4000,
		});
		expect(result.markdown).toContain('PUBLIC_PAGE_META_OK');
		for (const forbidden of [
			'SEALED_PAGE_META_DETAIL', 'SECRET_PAGE_META_DETAIL', 'NESTED_HIDDEN_PAGE_META_DETAIL',
			'NESTED_VISIBILITY_PAGE_META_DETAIL', 'NESTED_SECRECY_PAGE_META_DETAIL', 'AUDIENCE_PAGE_META_DETAIL',
			'NONCANON_PAGE_META_DETAIL', 'PRIVATE_PAGE_META_DETAIL',
		]) {
			expect(result.markdown).not.toContain(forbidden);
		}
	});
});
