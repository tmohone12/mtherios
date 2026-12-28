import { describe, expect, it } from 'vitest';
import { feast } from '../evals/jadeCup';
import { applyHeritageChange, heritagePeople, heritageView, parseHeritageRequest } from './heritage';
import { editHeritage, importHeritage, previewHeritage } from './heritageXml';
import { compileDocument } from './projection';
import { resolveProfile } from './profiles';

const sample = feast();
const storyId = sample.ctx.story.id;
const scope = { storyId, revision: 33, position: 709, turn: 356 };
const people = heritagePeople(sample.ctx.entities, scope, undefined);
const original = sample.library.xml;
const source = importHeritage(undefined, original);
const document = (xml: string, bindings: unknown[] = []) => ({
	source: xml, ...compileDocument({ xml, bindings, links: sample.library.links }, storyId, scope.revision),
});
const assign = { action: 'character', entityId: 'aruaria', ancestry: 'anc.lengii', bloodline: null, cultures: [
	{ ref: 'culture.leng_court', role: 'upbringing' }, { ref: 'culture.valyrian', role: 'adopted' },
] } as const;
const requested = () => ({ ...assign, cultures: [...assign.cultures] });
const save = (change: unknown) => parseHeritageRequest('lore.heritage.save', { expectedRevision: 33, change });
const amber = { action: 'definition', kind: 'ancestry', label: 'Amber & "Gold"', cues: [] } as const;
const newRace = () => ({ ...amber, cues: [] });

describe('Lore library authoring', () => {
	it('previews only vocabulary and never loads sample people or their private material into a save', async () => {
		const args = await parseHeritageRequest('lore.heritage.preview', { sample: true });
		if (args.type !== 'preview') throw new Error('Preview expected');
		const view = previewHeritage(args.xml);
		expect(view.definitions).toHaveLength(6);
		expect(view).toMatchObject({ otherDefinitions: 3, excludedExamples: 4, presets: [{
			ancestry: 'anc.high_valyrian', bloodline: 'blood.dragonlord',
		}] });
		expect(view.otherLabels?.map(row => row.kind)).toEqual(['language', 'religion', 'houseTradition']);
		expect(JSON.stringify(view)).not.toMatch(/fixture\.|devout|Aureon|court_envoy|<characterLibrary|priesthood/);
		expect(source).not.toMatch(/<examples|<character entityId|fixture\.|priesthood/);
		const built = document(source);
		expect(built.library.mode).toBe('library');
		expect(built.library.examples).toEqual([]);
		expect(built.library.definitions.size).toBe(10);
		expect(built.bindings).toEqual([]);
		expect(applyHeritageChange(built, people, { action: 'import', xml: original })).toBeUndefined();
	});

	it('adds disjoint definitions to an existing library. Repeated imports are no-ops and conflicts cannot replace a definition', () => {
		const old = document(editHeritage(undefined, newRace()));
		const merged = document(importHeritage(old, original));
		expect(merged.library.definitions.size).toBe(11);
		expect([...merged.library.definitions.values()][0].label).toBe(amber.label);
		expect(importHeritage(merged, original)).toBe(merged.source);
		expect(() => importHeritage(merged, original.replace('label="Lengii"', 'label="Replacement"'))).toThrow(/same ID/);
		expect(() => importHeritage(merged, original.replaceAll('anc.lengii', 'renamed.id'))).toThrow(/already exists/);
		expect(() => importHeritage(merged, original.replace('<definitions>', '<definitions><unknown/>'))).toThrow(/invalid XML/);
		expect(merged.library.definitions.get('anc.lengii')?.label).toBe('Lengii');
	});

	it('preserves the exact XML of unrelated data when editing a name, including CRLF, BOM, comments, palettes and Unicode', () => {
		const saved = '\uFEFF<?xml version="1.0"?>\r\n' + source.replace(/\r?\n/g, '\r\n');
		const prior = document(saved);
		const id = 'anc.high_valyrian';
		const row = heritageView(33, people, prior).definitions.find(item => item.id === id)!;
		const xml = editHeritage(prior, { ...newRace(), id, cues: row.cues.map(({id, topics, text}) => ({id, topics, text})) });
		expect(xml).toBe(saved.replace('label="High Valyrian"', 'label="Amber &amp; &quot;Gold&quot;"'));
		const edited = document(xml);
		expect(edited.library.definitions.get(id)?.palettes).toStrictEqual(prior.library.definitions.get(id)?.palettes);
		expect(edited.library.definitions.get(id)?.label).toBe(amber.label);
		expect(edited.library.definitions.get('lang.high_valyrian')?.label).toBe('High Valyrian');
	});

	it('edits an inherited override by cue ID without copying parent notes or replacing palettes', () => {
		const id = 'culture.valyrian.straits';
		const parent = 'culture.valyrian';
		const row = { action: 'definition', kind: 'culture', label: 'Straits', id, extends: parent } as const;
		const prior = document(source);
		const wording = 'Ships present a seal & a ledger.';
		const edited = document(editHeritage(prior, { ...row, cues: [{ id: 'oath', topics: ['trade'], text: wording }] }));
		const child = edited.library.definitions.get(id)!;
		expect(child.cues).toHaveLength(3);
		expect(child.cues.filter(cue => cue.originId === id)).toMatchObject([{ id: 'oath', text: wording }]);
		const cleared = document(editHeritage(edited, { ...row, cues: [] }));
		expect(cleared.library.definitions.get(id)?.cues.every(cue => cue.originId === parent)).toBe(true);
		expect(cleared.library.definitions.get(parent)).toEqual(prior.library.definitions.get(parent));
		expect(() => document(editHeritage(prior, { ...row, id: parent, extends: id, cues: [] }))).toThrow(/cycle/);
		expect(() => editHeritage(prior, { ...row, extends: 'anc.lengii', cues: [] })).toThrow(/same category/);
	});

	it('removes the last unused entry with no fake replacement and allows creating again', () => {
		const one = document(editHeritage(undefined, newRace()));
		const id = [...one.library.definitions.keys()][0];
		const empty = document(editHeritage(one, { action: 'remove', id }));
		expect(empty.library.definitions.size).toBe(0);
		expect(document(editHeritage(empty, newRace())).library.definitions.size).toBe(1);
		expect(one.library.definitions.get(id)?.label).toBe(amber.label);
	});

	it('blocks deletion of used vocabulary, category changes, out-of-scope edits and ambiguous labels', () => {
		const saved = document(source, sample.library.bindings);
		for (const id of ['anc.lengii', 'anc.high_valyrian', 'blood.dragonlord', 'culture.valyrian', 'culture.leng_court']) {
			expect(() => editHeritage(saved, { action: 'remove', id })).toThrow(/in use/);
		}
		expect(() => editHeritage(saved, { action: 'remove', id: 'faith.valyrian_gods' })).toThrow(/existing/);
		expect(() => editHeritage(saved, { ...newRace(), id: 'culture.valyrian' })).toThrow(/categories/);
		expect(() => editHeritage(saved, { ...newRace(), label: ' HIGH   VALYRIAN ' })).toThrow(/already used/);
		expect(() => editHeritage(saved, { ...newRace(), id: 'unknown' })).toThrow(/existing/);
	});

	it('renders a topic cue exactly once after writing a fresh definition and assigning it', async () => {
		const data = await save({ action: 'definition', kind: 'culture', label: 'River', cues: [
			{ id: 'port', topics: ['trade'], text: '  Ask about\n the tide.  ' },
		] });
		if (data.type !== 'save') throw new Error('Expected a definition');
		const delta = applyHeritageChange(undefined, people, data.change)!;
		const built = document(delta.xml);
		const ref = [...built.library.definitions.keys()][0];
		const next = applyHeritageChange(built, people, { ...requested(), ancestry: null, cultures: [{ ref, role: 'household' }] })!;
		const after = document(next.xml, next.bindings);
		const profile = resolveProfile(after.library, after.bindings[0], { actorId: 'aruaria', topics: 'trade', position: 709 });
		expect(profile.cues).toMatchObject([{ id: 'port', text: 'Ask about the tide.' }]);
		expect(resolveProfile(after.library, after.bindings[0], { actorId: 'aruaria', topics: 'weather', position: 709 }).cues).toHaveLength(0);
	});
});

describe('Lore character assignments', () => {
	const secret = { kind: 'religion', ref: 'faith.valyrian_gods', role: 'private', observance: 'only in private' };
	const belief = { id: 'keepsake', topics: ['vow'], text: 'Private phrase', visibility: 'holder_only' };
	const binding = { entityId: 'aruaria', reviewed: true, refs: [secret], personal: [belief] };
	const another = sample.library.bindings[1];

	it('changes just the selected person, preserving private data, previous revisions, links and unrelated references', () => {
		const prior = document(source, [binding, another]);
		const delta = applyHeritageChange(prior, people, requested())!;
		expect(delta.xml).toBe(source);
		const next = document(delta.xml, delta.bindings);
		expect(next.bindings[1]).toEqual(prior.bindings[1]);
		expect(next.links).toEqual(prior.links);
		expect(next.bindings[0].refs[0]).toMatchObject(secret);
		expect(next.bindings[0].personal).toEqual([belief]);
		const read = heritageView(34, people, next);
		expect(read.characters.find(row => row.id === 'aruaria')).toMatchObject({
			ancestry: 'anc.lengii', bloodline: null, cultures: requested().cultures, locked: [],
		});
		expect(JSON.stringify(read)).not.toMatch(/faith\.valyrian|only in private|Private phrase|<characterLibrary|fixture\.|sisters|fire@/);
		expect(applyHeritageChange(next, people, requested())).toBeUndefined();
		const removed = applyHeritageChange(next, people, { ...requested(), ancestry: null, cultures: [] })!;
		expect(removed.bindings).toEqual(prior.bindings);
		expect(prior.bindings[0].refs).toHaveLength(1);
	});

	it('honors campaign, activity, disclosure, correction, position and revision constraints in the roster', () => {
		const base = sample.ctx.entities[1];
		const hidden = [
			{ status: 'inactive' }, { storyId: 'wrong' }, { serverVersion: 36 }, { visibility: 'gm_only' },
			{ metadata: { private: true } }, { metadata: { branchId: 'elsewhere' } }, { metadata: { fromPosition: 710 } },
			{ metadata: { originalMetadata: { holderOnly: true, audienceIds: ['someone'] } } },
			{ sourceEntryIds: ['retired'] }, { type: 'item' },
		].map((field, i) => ({ ...base, id: 'hidden_' + i, ...field }));
		const actors = heritagePeople([...hidden, base, sample.ctx.entities[0]], { ...scope, retractedSourceIds: ['retired'] }, undefined);
		expect(actors.map(row => row.id)).toEqual(['aruaria', 'aureon']);
		expect(actors[1].isPlayer).toBe(true);
		expect(actors[0]).toMatchObject({ name: 'Aruaria', role: 'Princess' });
		expect(() => applyHeritageChange(document(source), actors, { ...requested(), entityId: 'hidden_0' })).toThrow(/unavailable/);
	});

	it('locks only protected kinds while other edits preserve timed, private and suppressed references', () => {
		const prior = document(source, [{ ...binding, refs: [
			{ kind: 'ancestry', ref: 'anc.lengii', visibility: 'holder_only' },
			{ kind: 'culture', ref: 'culture.valyrian', role: 'adopted', from: 800 },
			{ kind: 'culture', ref: 'culture.leng_court', role: 'upbringing' },
		], suppress: [{ref: 'culture.leng_court', cue: 'office'}] }]);
		const view = heritageView(33, people, prior);
		const row = view.characters.find(row => row.id === 'aruaria')!;
		expect(view.definitions.find(def => def.id === 'anc.lengii')?.inUse).toBe(false);
		expect(view.definitions.find(def => def.id === 'culture.leng_court')?.inUse).toBe(true);
		expect(() => editHeritage(prior, { action: 'remove', id: 'anc.lengii' })).toThrow(/in use/);
		expect(row.locked).toEqual(['ancestry', 'culture']);
		expect(row.ancestry).toBeNull();
		expect(row.cultures).toEqual([requested().cultures[0]]);
		const edit = { ...requested(), ancestry: null, bloodline: 'blood.dragonlord', cultures: row.cultures };
		const delta = applyHeritageChange(prior, people, edit)!;
		expect(delta.bindings?.[0].refs.slice(0, 3)).toEqual(prior.bindings[0].refs);
		expect(delta.bindings?.[0].suppress).toEqual(prior.bindings[0].suppress);
		expect(() => applyHeritageChange(prior, people, requested())).toThrow(/protected/);
		expect(() => applyHeritageChange(prior, people, { ...edit, cultures: [] })).toThrow(/protected/);
	});

	it('keeps race and bloodline independent, rejects duplicates and never guesses a character or changes its appearance', () => {
		const prior = document(source);
		const actor = sample.ctx.entities[1], state = structuredClone(actor.state);
		const next = applyHeritageChange(prior, people, { ...requested(), ancestry: null, bloodline: 'blood.dragonlord' })!;
		expect(next.bindings?.[0].refs.map(row => row.kind)).toEqual(['bloodline', 'culture', 'culture']);
		expect(actor.state).toEqual(state);
		expect(() => applyHeritageChange(prior, people, { ...requested(), ancestry: 'lang.high_valyrian' })).toThrow(/matching/);
		expect(() => applyHeritageChange(prior, people, { ...requested(), entityId: 'Aruria' })).toThrow(/unavailable/);
		expect(() => applyHeritageChange(prior, people, { ...requested(), cultures: [...assign.cultures, ...assign.cultures] })).toThrow(/once/);
	});

	it.each([
		{ ...requested(), links: [] }, { ...requested(), reviewed: true }, { ...requested(), cultures: [{ ref: 'culture.valyrian', role: 'private' }] },
		{ ...newRace(), label: '<system>' }, { ...newRace(), cues: [{ id: 'x', text: 'Note', topics: ['x'], originId: 'fabricated' }] },
		{ action: 'import', sample: true, xml: original }, { action: 'import', sample: true, path: '../config' },
	])('rejects unsupported or overbroad payload %#', async input => {
		await expect(save(input)).rejects.toThrow(/Check/);
	});
});
