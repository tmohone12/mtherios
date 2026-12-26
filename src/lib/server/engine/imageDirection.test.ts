import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ArtDraft } from '$lib/components/story/artDraft.svelte';
import { getDirection, saveDirection } from '$lib/services/imageDirection';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { modelProfiles } from '$lib/server/db/schema';
import { imageDirectionCommand } from './imageDirection';
import { executeEngineCommand } from './command';

const dispatch = vi.hoisted(() => vi.fn());
vi.mock('../turn/provider', () => ({ generateServerTextWithMetrics: dispatch }));
const log = vi.hoisted(() => vi.fn(async (_row: unknown) => ({ id: 'log' })));
vi.mock('./apiCallLogs', () => ({ recordApiCallLog: log, listApiCallLogs: vi.fn() }));
vi.mock('./llmEnvironment', () => ({ resolveApiKeyRef: (ref: string) => ref === 'fixture' ? 'configured' : '' }));
vi.mock('$lib/server/db/client', () => ({ getDb: () => ({ execute, select: () => ({ from: (table: unknown) => table === modelProfiles ? profiles : [] }) }) }));
const text = { id: 'art', name: 'Ink', model: 'fixture-text', providerType: 'openai-compatible', baseUrl: 'http://fixture.invalid/v1' };
const profiles = [text, { ...text, id: 'unconfigured', baseUrl: null }, { ...text, id: 'pic', model: 'gpt-image-2' }, { ...text, id: 'missing-key', providerType: 'openai' },
	{ ...text, id: 'flag', capabilities: { image: true } }, { ...text, id: 'sogni', providerType: 'sogni' }];
const saved = { style: 'oil' as const, custom: '', profileId: 'art', templates: { scene: 'Dutch angle', portrait: '', location: '' } };
const queries: { sql: string; params: unknown[] }[] = [];
let claims: unknown[] = [];
const stories = new Map<string, unknown>();
const character = { name: 'Iris', type: 'character', description: 'PRIVATE history', metadata: { notes: 'PRIVATE' }, state: {
	species: 'wyrm', currentForm: 'dragon', presentation: 'linen sash', appearance: { wings: 'ivory wings', note: 'PRIVATE' },
	visualDescriptors: { distinguishing: 'forked crest', secret: 'PRIVATE' }, gmNotes: 'PRIVATE',
} };
const place = { name: 'Bell Arch', type: 'location', description: 'Red brick above green water.', state: { atmosphere: 'mist', secrets: 'PRIVATE' } };
let cast: { name: string; type: string; state: Record<string, unknown>; description: string; alias_conflict?: boolean; metadata?: Record<string, unknown> }[] = [character, place];
let passage = '';
const execute = vi.fn((statement: SQL) => {
	const query = new PgDialect().sqlToQuery(statement);
	queries.push(query);
	if (/from story_entries/i.test(query.sql)) return query.params.includes('entry') ? [{ content: passage }] : [];
	if (/location_lore_rows/.test(query.sql)) {
		const base = { ...place, storyId: 'a', status: 'active', visibility: 'public', metadata: {} };
		return [{ places: [{ ...base, id: 'place-id' }, { ...base, id: 'city', name: 'Saltmere' }], claims,
			edges: [{ storyId: 'a', id: 'parent', type: 'part-of', sourceEntityId: 'place-id', targetEntityId: 'city', bidirectional: false }] }];
	}
	if (/from entities/i.test(query.sql)) {
		const rows = cast.map(row => ({ metadata: {}, ...row }));
		if (query.params.includes('portrait-id')) return rows.filter(row => row.type === 'character').slice(0, 1);
		if (query.params.includes('place-id')) return rows.filter(row => row.type === 'location').map(row => ({ ...row, current_turn: 7 }));
		return query.params.includes('stale') ? [] : rows;
	}
	const id = String(query.params.at(-1));
	if (!stories.has(id)) return [];
	if (/update stories/i.test(query.sql)) stories.set(id, JSON.parse(String(query.params[0])));
	return [{ direction: stories.get(id) }];
});
const run = (action: string, args: unknown = {}, story = 'a') => imageDirectionCommand(story, `image.direction.${action}`, args);
let expectedProfile: string;
beforeEach(async () => {
	stories.clear(); stories.set('a', null); stories.set('b', null);
	const initial = await run('get');
	if (!('profiles' in initial)) throw new Error('Expected profiles');
	expectedProfile = initial.profiles[0].binding;
	queries.length = 0;
	claims = [];
	dispatch.mockReset();
	log.mockClear();
	cast = [character, place];
	passage = '🗓 12 June 2030 | Day 3\n[Time: noon] HP: 18/22\n“Hello there,” Iris said. They planned the trip. Iris lunges through rain at Bell Arch. The water glows gold.';
});

it('only offers configured text models; atomically replaces one story key and never dispatches', async () => {
	const initial = await run('get');
	expect(initial).toMatchObject({ settings: { style: 'cinematic', profileId: null }, profiles: [{ id: 'art', label: expect.stringContaining('fixture-text') }], defaults: { scene: expect.any(String), portrait: expect.any(String), location: expect.any(String) } });
	expect(JSON.stringify(initial)).not.toContain('fixture.invalid');
	expect(await run('save', { settings: saved })).toMatchObject({ settings: saved });
	expect(queries.at(-1)?.sql).toMatch(/coalesce\(settings.*\|\|.*imageDirection.*where id/is);
	expect(await run('get')).toMatchObject({ settings: saved });
	expect(await run('get', {}, 'b')).toEqual(initial);
	expect(dispatch).not.toHaveBeenCalled();
});

it.each(['typesafe/jev-1.13', '~typesafe/jev-latest'])('excludes configured decision-only %s even for a stale selection', async model => {
	const decision = { ...text, id: 'decision', providerType: 'openrouter', apiKeyRef: 'fixture', model };
	profiles.push(decision);
	try {
		const settings = { ...saved, profileId: decision.id };
		expect.soft(await run('get')).toMatchObject({ profiles: [{ id: text.id }] });
		await expect(run('save', { settings })).rejects.toThrow(/configured text model/);
		stories.set('a', settings);
		await expect(run('draft', { mode: 'ai', expectedProfile, target: scene })).rejects.toThrow(/configured text model/);
		expect(dispatch).not.toHaveBeenCalled();
		await draftInputs(scene);
		expect(dispatch).toHaveBeenCalledOnce();
	} finally { profiles.pop(); }
});

it('rejects wrong scope, unknown keys, incompatible profiles and invalid directions', async () => {
	for (const id of ['__app__', 'missing']) await expect(run('get', {}, id)).rejects.toThrow();
	for (const override of [{ profileId: 'pic' }, { profileId: 'unknown' }, { apiKey: 'bad' }, { style: 'other' }, { custom: 'x'.repeat(601) }, { templates: { ...saved.templates, scene: 'x'.repeat(801) } }]) {
		await expect(run('save', { settings: { ...saved, ...override } })).rejects.toThrow();
	}
	expect(stories.get('a')).toBeNull();
});

it('does not accept endpoint or credential text as art direction', async () => {
	stories.set('a', saved);
	await expect(run('save', { settings: { ...saved, custom: 'https://fixture.invalid' } })).rejects.toThrow();
	await expect(run('draft', { mode: 'ai', expectedProfile, target: scene, previous: 'Authorization: Bearer fixture' })).rejects.toThrow();
	expect(dispatch).not.toHaveBeenCalled();
});

const scene = { entryId: 'entry' };
const portrait = { kind: 'portrait', entityId: 'portrait-id' } as const;
const location = { kind: 'location', entityId: 'place-id' } as const;

// Only replace transport: serialize both sides of the real client and command contracts.
function connect(beforeAI?: () => void) {
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		expect(url).toBe('/api/engine/command');
		const request = JSON.parse(String(init.body));
		if (request.args.mode === 'ai') beforeAI?.();
		return Response.json(await executeEngineCommand(request));
	});
}
afterEach(() => vi.unstubAllGlobals());

it.each(['profile', 'model', 'endpoint'])('blocks a changed %s between preflight and server dispatch', async change => {
	const other = { ...text, id: 'second' };
	profiles.push(other);
	try {
		connect(() => {
			if (change === 'profile') stories.set('a', { ...saved, profileId: other.id });
			else profiles[0] = change === 'model' ? { ...text, model: 'new-model' } : { ...text, baseUrl: 'https://other.invalid' };
		});
		await saveDirection('a', saved);
		const draft = new ArtDraft('a', scene);
		await draft.loadProfile();
		expect(draft.profile?.label).toContain(text.model);
		expect(draft.profile?.binding).toMatch(/^[a-f0-9]{16}$/);
		expect(draft.profile?.label).not.toContain(draft.profile!.binding);
		draft.edit('An untouched draft');
		await draft.generate();
		expect(dispatch).not.toHaveBeenCalled();
		expect(draft.error).toBeTruthy();
		expect(draft.prompt).toBe('An untouched draft');
	} finally {
		profiles.pop();
		profiles[0] = text;
	}
});

it('round trips story settings, local shots and disclosed text requests through the real client', async () => {
	connect();
	passage = "⚓ Harbor — Monday, June 17 — Rain\nTime: 08:30\n'Wait here!'\nA vendor counts coins. Iris reaches for a silver rope at Bell Arch. A gull disappears. [GM] SENTINEL";
	cast = [{ ...character, state: {}, description: 'A copper dragon with four legs and enormous wings. [private] SENTINEL' },
		{ ...place, description: 'Red brick above green water.\\nHidden: SENTINEL. A silver SENTINEL glows.' }];
	dispatch.mockResolvedValue({ text: 'A steep view down the pier.' });
	const baseline = new ArtDraft('a', portrait);
	await baseline.prefill();
	expect(baseline.prompt).toContain('four legs and enormous wings');
	cast[0].state.presentation = 'linen sash';
	for (const style of ['oil', 'graphic'] as const) {
		await saveDirection('a', { ...saved, style });
		expect((await getDirection('a')).settings).toEqual({ ...saved, style });
		expect((await getDirection('b')).settings.profileId).toBeNull();
		for (const target of [scene, portrait, location]) {
			const draft = new ArtDraft('a', target);
			await draft.loadProfile();
			await draft.prefill();
			expect(dispatch).not.toHaveBeenCalled();

			if (target === scene) {
				expect(draft.prompt).toContain('Iris reaches for a silver rope at Bell Arch');
				expect(draft.prompt).not.toMatch(/vendor|gull/);
			}
			await draft.generate();
			expect(draft.preview).toBe('A steep view down the pier.');
			expect(dispatch).toHaveBeenCalledOnce();
			const request = dispatch.mock.calls[0][0];
			expect(request.profile.id).toBe(draft.profile?.id);
			expect(draft.profile?.label).toContain(request.model);
			const { previous, ...outbound } = JSON.parse(request.prompt);
			expect(previous).toBe(draft.prompt);
			for (const value of [draft.prompt, JSON.stringify(outbound)]) {
				expect(value).not.toMatch(/SENTINEL|Wait here|June|08:30/);
				expect(value).toMatch(style === 'oil' ? /oil painting/ : /Graphic novel/);
				if (target !== portrait) expect(value).toContain('Red brick');
				if (target !== location) {
					expect(value).toContain('four legs and enormous wings');
					expect(value).toContain('linen sash');
				}
			}
			dispatch.mockClear();
		}
	}
	cast[0].alias_conflict = true;
	const ambiguous = new ArtDraft('a', scene);
	await ambiguous.prefill();
	await ambiguous.loadProfile();
	await ambiguous.generate();
	expect(ambiguous.prompt + dispatch.mock.calls[0][0].prompt).not.toMatch(/dragon|linen sash|SENTINEL/);
});
async function local(target: unknown) {
	const result = await run('draft', { mode: 'local', target });
	if (!('prompt' in result)) throw new Error('Expected a draft');
	return result.prompt;
}

it('selects a single visual beat and enriches only unambiguous visible names', async () => {
	stories.set('a', saved);
	const prompt = await local(scene);
	for (const part of ['Iris lunges', 'ivory wings', 'Red brick', 'Dutch angle', 'oil']) expect(prompt).toContain(part);
	expect(prompt).not.toMatch(/Hello|June|🗓|HP|noon|planned|glows|PRIVATE/);
	const entry = queries[1];
	expect(entry.sql).toMatch(/story_id.*id.*narration/s);
	expect(entry.sql).toContain('secrecy');
	expect(entry.params).toEqual(expect.arrayContaining(['a', 'entry']));
	cast.push({ ...character, name: 'IRIS' });
	expect(await local(scene)).not.toContain('ivory wings');
	expect(dispatch).not.toHaveBeenCalled();
});

it('scopes active entity reads by story, visibility, type and id; keeps visual identity not notes', async () => {
	const prompt = await local(portrait);
	for (const part of ['wyrm', 'dragon', 'linen sash', 'forked crest', 'ivory wings']) expect(prompt).toContain(part);
	expect(prompt).not.toMatch(/PRIVATE|tunic|neutral background/);
	expect(queries[1].sql).toMatch(/story_id.*active.*public.*player_known/s);
	expect(queries[1].params).toEqual(expect.arrayContaining(['a', 'character', 'portrait-id']));
	const landscape = await local(location);
	expect(landscape).toMatch(/Bell Arch.*Red brick/s);
	expect(landscape).toContain('mist');
	expect(landscape).not.toMatch(/PRIVATE|Iris/);
	expect(queries.findLast(q => /from entities/i.test(q.sql))?.params).toEqual(expect.arrayContaining(['a', 'location', 'place-id']));
	for (const target of [{ entryId: 'stale' }, { ...portrait, entityId: 'stale' }, { ...portrait, ...scene }]) await expect(local(target)).rejects.toThrow();
	expect(dispatch).not.toHaveBeenCalled();
});

it('applies seven treatments and keeps long custom instructions inside the picture contract', async () => {
	const prompts = new Set<string>();
	for (const style of ['cinematic', 'oil', 'photo', 'dark', 'anime', 'graphic', 'custom']) {
		stories.set('a', { ...saved, style, custom: 'ochre '.repeat(100), templates: { ...saved.templates, portrait: 'low angle '.repeat(80) } });
		const prompt = await local(portrait);
		expect(prompt.length).toBeLessThanOrEqual(1800);
		expect(prompt).toContain('low angle');
		expect(prompt).toContain('Iris');
		if (style === 'custom') expect(prompt).toContain('ochre');
		prompts.add(prompt);
	}
	expect(prompts.size).toBe(7);
});

it.each([scene, portrait, location])('sends curated evidence and variation only to the selected text model for %o', async target => {
	stories.set('a', saved);
	const prompt = 'A close view rimmed by reflected light.';
	dispatch.mockResolvedValue({ text: ` ${prompt} `, finishReason: 'stop' });
	expect(await run('draft', { mode: 'ai', expectedProfile, target, previous: 'Earlier framing' })).toEqual({ prompt });
	expect(dispatch).toHaveBeenCalledOnce();
	const request = dispatch.mock.calls[0][0];
	expect(request).toMatchObject({ model: 'fixture-text', profile: { id: 'art', baseUrl: text.baseUrl } });
	expect(request.system).toMatch(/data/i);
	expect(request.system).toMatch(/one/i);
	expect(request.prompt).toContain('Earlier framing');
	expect(request.prompt).toContain('oil');
	if (target === scene) for (const part of ['Dutch angle', 'glows gold', 'Iris lunges']) expect(request.prompt).toContain(part);
	if (target !== location) expect(request.prompt).toContain('linen sash');
	if (target !== portrait) expect(request.prompt).toContain('Red brick');
	expect(request.prompt).not.toMatch(/PRIVATE|Hello|HP:|2030|fixture.invalid/);
});

it('fails closed before dispatch on missing or changed profiles, invalid arguments or stale targets', async () => {
	const args = { mode: 'ai', expectedProfile, target: scene };
	for (const profileId of [null, 'pic', 'deleted']) {
		stories.set('a', { ...saved, profileId });
		await expect(run('draft', args)).rejects.toThrow(/model/);
	}
	stories.set('a', saved);
	for (const extra of [{ target: { entryId: 'stale' } }, { profileId: 'art' }, { url: 'bad' }, { previous: 'x'.repeat(1801) }]) {
		await expect(run('draft', { ...args, ...extra })).rejects.toThrow();
	}
	expect(dispatch).not.toHaveBeenCalled();
});

it('does not leak provider errors, pass malformed output or silently fallback', async () => {
	stories.set('a', saved);
	const ai = () => run('draft', { mode: 'ai', expectedProfile, target: portrait });
	dispatch.mockRejectedValueOnce(new Error('PRIVATE endpoint'));
	await expect(ai()).rejects.toThrow(/^Could not draft the illustration\.$/);
	for (const text of ['bad', 'x'.repeat(1801), '```prompt```', '{"error":"PRIVATE"}', 'Error: PRIVATE', 'Provider failure: API key missing', '<html>PRIVATE</html>']) {
		dispatch.mockResolvedValueOnce({ text });
		await expect(ai()).rejects.toThrow(/^Could not draft the illustration\.$/);
	}
	dispatch.mockResolvedValueOnce({ text: 'A long unfinished dra', finishReason: 'length' });
	await expect(ai()).rejects.toThrow();
});

it('keeps accounting for the chosen model without exposing the provider failure', async () => {
	stories.set('a', saved);
	dispatch.mockImplementationOnce(async ({ onAttempt }) => {
		await onAttempt({ status: 'error', attemptId: 'mock', model: text.model, error: 'PRIVATE failure', usage: {} });
		throw new Error('PRIVATE failure');
	});
	await expect(run('draft', { mode: 'ai', expectedProfile, target: scene })).rejects.toThrow();
	expect(log).toHaveBeenCalledOnce();
	expect(log.mock.calls[0][0]).toMatchObject({ storyId: 'a', profileId: 'art', model: text.model, status: 'error' });
	expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
});

it('captures visible distinct features and dress even as short lists', async () => {
	cast = [{ ...character, state: { distinctiveFeatures: ['notched ear', 'coral eyes'], attire: ['wool shawl', { note: 'PRIVATE' }] } }];
	const prompt = await local(scene);
	expect(prompt).toContain('notched ear');
	expect(prompt).toContain('wool shawl');
	expect(prompt).not.toContain('PRIVATE');
});

it('drops hidden sections, nested nonpublic descriptors, speaker labels and dated headers', async () => {
	passage = 'Monday, June 17, 2024\nIris: Hold the silver door!\nIris spreads her wings in moonlight.\n## GM Notes\nAn obsidian tower glows.';
	cast = [{ ...character, state: { ...character.state, appearance: { ...character.state.appearance, visibility: 'secret' } } }];
	stories.set('a', saved);
	dispatch.mockResolvedValue({ text: 'The crest framed in moonlight.' });
	await run('draft', { mode: 'ai', expectedProfile, target: scene });
	const prompt = dispatch.mock.calls[0][0].prompt;
	expect(prompt).toContain('spreads her wings');
	expect(prompt).not.toMatch(/silver door|2024|ivory wings|obsidian/);
});

async function draftInputs(target: unknown = scene) {
	stories.set('a', saved);
	dispatch.mockResolvedValue({ text: 'A silhouette framed in mist.' });
	const prompt = await local(target);
	await run('draft', { mode: 'ai', expectedProfile, target });
	return [prompt, dispatch.mock.calls.at(-1)![0].prompt as string];
}

it.each([{ visibility: 'secret' }, { nonCanon: true }, { mergedInto: 'other' }])('excludes subject metadata %j without hiding public narration', async metadata => {
	passage = 'Iris reaches for a rope at Bell Arch.';
	cast = [character, place].map(row => ({ ...row, metadata }));
	for (const input of await draftInputs(scene)) {
		expect(input).toContain(passage);
		expect.soft(input).not.toMatch(/ivory wings|Red brick|linen sash|green water/);
	}
	for (const target of [portrait, location]) {
		await expect.soft(local(target)).rejects.toThrow(/player-visible/);
		await expect.soft(run('draft', { target, mode: 'ai', expectedProfile })).rejects.toThrow(/player-visible/);
	}
	expect(dispatch).toHaveBeenCalledOnce();
});

it('reads metadata for every subject and retains public details in both modes', async () => {
	cast = [character, place].map(row => ({ ...row, metadata: {} }));
	for (const target of [scene, portrait, location]) {
		for (const input of await draftInputs(target)) {
			if (target !== location) expect(input).toContain('ivory wings');
			if (target !== portrait) expect(input).toContain('Red brick');
		}
	}
	const reads = queries.filter(q => /from entities/i.test(q.sql) && !/location_lore_rows/.test(q.sql));
	expect(reads.length).toBeGreaterThan(0);
	for (const query of reads) expect(query.sql).toMatch(/metadata.*from entities/is);
});

it('uses current visible geography for a lore-only district before inherited landmarks', async () => {
	cast = [{ ...place, description: '', state: { locationKind: 'district' } }];
	const fact = (id: string, statement: string, owner = 'place-id', scope = 'self', validToTurn = 8) => ({
		id, statement, subjectEntityId: owner, storyId: 'a', type: 'lore', status: 'active', visibility: 'player_known',
		metadata: { validToTurn, locationLore: { version: 1, category: 'geography', scope, origin: 'foundation', salience: 'core' } },
	});
	claims = [fact('walls', 'Grey sea walls. (GM only) A silver SENTINEL.', 'city', 'descendants'),
		fact('skyline', 'Slate roofs climb to a white lighthouse. **GM-only notes:** Backstory. Red SENTINEL.'),
		fact('self', 'Green SENTINEL.', 'city'), fact('old', 'Gold SENTINEL.', 'place-id', 'self', 7),
		{ ...fact('hidden', 'Blue SENTINEL.'), visibility: 'secret' }];
	for (const input of await draftInputs(location)) {
		expect(input).toMatch(/Bell Arch.*Slate roofs.*white lighthouse.*Saltmere.*Grey sea walls/s);
		expect(input).not.toMatch(/SENTINEL|Backstory/);
	}
	expect(queries.at(-1)?.params).toEqual(['a', 'place-id', 7]);
});

it.each([' GM ONLY — Backstory.', ' **GM-only notes:** Backstory.', ' (GM only) Backstory.',
	' [secret]', ' GM only:', ' **Private:**', '\\n[gm-only]', '\n[hidden]'])('cuts off the entire marked tail before scoring: %j', async marker => {
	const original = place.description;
	try {
		place.description = `Slate quay.${marker} A silver tunnel runs under the pier.\nBlue vault.`;
		passage = `Iris reaches for Bell Arch.${marker} Iris grips a golden key.\nRed torch.`;
		for (const target of [location, scene]) {
			for (const input of await draftInputs(target)) {
				expect.soft(input).toContain('Slate quay');
				expect.soft(input).not.toMatch(/silver tunnel|Blue vault|golden key|Red torch/);
			}
		}
	} finally { place.description = original; }
});

it('lets the image model choose a natural portrait pose instead of repeating a fixed angle', async () => {
	const initial = await run('get');
	if (!('defaults' in initial)) throw new Error('Expected defaults');
	expect(initial.defaults.portrait).not.toMatch(/three-quarter|instant of a turn/i);
	expect(initial.defaults.portrait).toMatch(/pose/i);
	const prompt = await local(portrait);
	expect(prompt).not.toMatch(/three-quarter|instant of a turn/i);
});

it('includes public about, bio and full appearance in portrait prompts without leaking private notes', async () => {
	const about = 'Twenty-three-year-old pureblood scion and sole surviving head of House Zaldaerys. Tall, lean-muscled, with pale silver-gold hair and deep amethyst eyes. [secret] Hidden lineage secret.';
	const bio = 'Born ~275 AC at the Eastern Residency guarding the Saffron Straits, drilled in classical Freehold blade-craft. [gm-only] Secret prophecy.';
	const appearance = 'Pale silver-gold hair worn clean of Essosi dyes, deep amethyst eyes flecked with pale gold, aristocratic bone structure, calloused sword-hand, uncanny tolerance for fierce heat, and a scar hidden beneath his collar.';
	cast = [{
		name: 'Aureon Zaldaerys', type: 'character', description: about,
		metadata: { notes: 'PRIVATE' },
		state: { bio, appearance, presentation: 'Sovereign Valyrian attire in the Hall of a Thousand Thrones', background: 'PRIVATE background' },
	}];
	for (const input of await draftInputs(portrait)) {
		expect.soft(input).toContain('Twenty-three-year-old pureblood scion');
		expect.soft(input).toContain('Born ~275 AC at the Eastern Residency');
		expect.soft(input).toContain('scar hidden beneath his collar');
		expect.soft(input).toContain('Sovereign Valyrian attire');
		expect.soft(input).not.toMatch(/Hidden lineage secret|Secret prophecy|PRIVATE|Nest the focal point/);
		expect.soft(input.length).toBeLessThanOrEqual(1800);
	}
	// Deduplicates when description and state.bio are identical, and supports metadata.appearance fallback.
	const shared = 'Second royal daughter of God-Empress Khiara IV and younger sister to Crown Princess Mhea';
	cast = [{ name: 'Aruari', type: 'character', description: `${shared}.`, metadata: { appearance: 'Six feet nine inches tall with burnished-teak skin and an opal on her forehead.' }, state: { bio: `${shared}.` } }];
	for (const input of await draftInputs(portrait)) {
		expect.soft(input.split(shared)).toHaveLength(2);
		expect.soft(input).toContain('opal on her forehead');
	}
});

it('recovers public biography anatomy once without history or private notes for scene enrichment', async () => {
	const anatomy = 'A copper dragon with four legs and enormous wings';
	const bio = `Ember once hunted a silver dragon. ${anatomy}. Born at the citadel.\\n[gm-only] A black dragon with ivory horns.`;
	passage = 'Ember dives over the pier.';
	for (const source of ['both', 'description', 'bio']) {
		cast = [{ name: 'Ember', type: 'character', description: source === 'bio' ? '' : bio,
			state: { bio: source === 'description' ? undefined : bio, background: 'A green dragon with golden scales.' } }];
		for (const input of await draftInputs(scene)) {
			expect.soft(input.split(anatomy)).toHaveLength(2);
			expect.soft(input).not.toMatch(/hunted|citadel|ivory horns|golden scales/);
		}
	}
	cast[0].state.appearance = { legs: 'six legs', wings: 'opal wings' };
	for (const input of await draftInputs(scene)) {
		expect(input).toContain('opal wings');
		expect(input).not.toMatch(/copper dragon|four legs|enormous wings/);
	}
});

it('keeps wardrobe independent of public anatomy for scene enrichment', async () => {
	passage = 'Ember dives over the pier.';
	const anatomy = 'A copper dragon with four legs and enormous wings';
	const sash = { presentation: 'linen sash' };
	const cases = [
		{ fields: sash, expected: ['linen sash'], fallback: true },
		{ fields: { appearance: { attire: 'silk scarf', accessories: ['pearl pin'] } }, expected: ['silk scarf', 'pearl pin'], fallback: true },
		{ fields: { visualDescriptors: { outfit: 'blue vest' } }, expected: ['blue vest'], fallback: true },
		{ fields: { clothing: 'green cape' }, expected: ['green cape'], fallback: true, text: `${anatomy} wearing a red cloak.` },
		{ fields: { ...sash, currentForm: 'white fox' }, expected: ['linen sash', 'white fox'], fallback: false },
		{ fields: { ...sash, species: 'sylph' }, expected: ['linen sash', 'sylph'], fallback: false },
		{ fields: { appearance: { legs: 'six legs', attire: 'linen sash' } }, expected: ['linen sash', 'six legs'], fallback: false },
		{ fields: { ...sash, appearance: 'a spotted wolf' }, expected: ['linen sash', 'spotted wolf'], fallback: false },
		{ fields: { ...sash, currentForm: 'white fox', appearance: { face: 'fine '.repeat(32), eyes: 'blue '.repeat(32), fur: 'soft '.repeat(32) } },
			expected: ['linen sash', 'white fox'], fallback: false },
		{ fields: sash, expected: ['linen sash'], fallback: false, text: 'Born at the citadel. Ember wears a red cloak.' },
	];
	for (const { fields, expected, fallback, text } of cases) {
		const bio = `${text ?? `${anatomy}.`} [private] A black dragon with ivory horns.`;
		cast = [{ name: 'Ember', type: 'character', description: bio, state: { bio, ...fields } }];
		for (const input of await draftInputs(scene)) {
			for (const fact of expected) expect.soft(input).toContain(fact);
			if (fallback) expect.soft(input.split(anatomy), expected.join(', ')).toHaveLength(2);
			else expect.soft(input).not.toMatch(/copper dragon|four legs|enormous wings/);
			expect.soft(input).not.toMatch(/ivory horns|black dragon|red cloak|citadel/);
		}
	}
});

it('does not attribute a companion or a past encounter to a scene character without structured appearance', async () => {
	passage = 'Iris dives over the pier.';
	cast = [{ ...character, state: { bio: 'Mira has silver eyes. Iris rescued a red fox. Iris has amber eyes.' } }];
	for (const input of await draftInputs(scene)) {
		expect.soft(input).not.toMatch(/Mira|silver eyes|red fox/);
		expect.soft(input).toContain('amber eyes');
	}
});

it('discards the dated harbor HUD and single-quoted speech but keeps contractions', async () => {
	passage = "⚓ Harbor — Monday, June 17 — Light rain\n'Hold the silver line!'\nIris dives off the pier.";
	for (const input of await draftInputs()) {
		expect.soft(input).toContain('Iris dives off the pier');
		expect.soft(input).not.toMatch(/Harbor|Monday|June|Light rain|silver line/);
	}
	passage = "'Don't turn!' Iris doesn't release the sailor's rope.";
	for (const input of await draftInputs()) expect(input).toContain("Iris doesn't release the sailor's rope");
});

it('keeps names starting with a marker word outside brackets', async () => {
	passage = 'Secretariat turns in the rain. [GM only] A copper bell swings.';
	for (const input of await draftInputs()) {
		expect(input).toContain('Secretariat turns');
		expect(input).not.toContain('copper bell');
	}
});

it('separates distinct moments before choosing a shot', async () => {
	passage = 'Iris reaches for a silver rope, and hours later Mira arrives in the city.';
	const [prompt, outbound] = await draftInputs();
	expect(prompt).toContain('Iris reaches for a silver rope.');
	expect(prompt).not.toMatch(/Mira|later/);
	expect(JSON.parse(outbound).evidence.shots).toEqual(['Iris reaches for a silver rope', 'Mira arrives in the city.']);
});

it('omits enrichment when another entity owns the same alias in this story', async () => {
	for (const alias_conflict of [false, true]) {
		cast = [{ ...character, alias_conflict }, place];
		for (const input of await draftInputs()) {
			expect(input).toContain('Red brick');
			expect(input.includes('ivory wings')).toBe(!alias_conflict);
		}
	}
	const query = queries.find(q => q.sql.includes('entity_aliases'))?.sql;
	expect(query).toMatch(/story_id = entities.story_id.*entity_id <> entities.id.*normalized_alias.*entities.name/is);
});

it('refuses stale replies when the passage changes during generation', async () => {
	stories.set('a', saved);
	dispatch.mockImplementationOnce(async () => { passage = 'Different scene.'; return { text: 'The crest framed in moonlight.' }; });
	await expect(run('draft', { mode: 'ai', expectedProfile, target: scene })).rejects.toThrow(/changed/);
});

it('uses a coherent sparse fallback, not the raw dialogue or an invented costume', async () => {
	passage = '“Is that all?”';
	expect(await local(scene)).toMatch(/quiet pause/);
	passage = 'Iris glides over the sea.';
	const shot = await local(scene);
	expect(shot).toMatch(/full silhouette/i);
	expect(shot).not.toMatch(/tunic|neutral background/);
});

it('routes settings and local drafts through the engine and sanitizes failed commands', async () => {
	const command = (name: string, args: Record<string, unknown>) => executeEngineCommand({ storyId: 'a', command: `image.direction.${name}`, args });
	expect(await command('save', { settings: saved })).toMatchObject({ status: 'succeeded', result: { settings: saved } });
	expect(await command('get', {})).toMatchObject({ status: 'succeeded', result: { settings: saved } });
	expect(await command('draft', { target: portrait, mode: 'local' })).toMatchObject({ status: 'succeeded', result: { prompt: expect.stringContaining('Iris') } });
	expect(dispatch).not.toHaveBeenCalled();
	dispatch.mockRejectedValueOnce(new Error('PRIVATE'));
	expect(await command('draft', { target: scene, mode: 'ai' })).toMatchObject({ status: 'failed' });
	expect(dispatch).not.toHaveBeenCalled();
	expect(await command('draft', { target: scene, mode: 'ai', expectedProfile })).toMatchObject({ status: 'failed', error: 'Could not draft the illustration.' });
});
