import { describe, expect, it } from 'vitest';
import { feast } from '../evals/jadeCup';
import {
	buildSceneGraph, reviewedLinkInputSchema, reviewedLinkSchema, sceneGraphSourceEntryIds,
	type ReviewedLink, type SceneGraphInput, type SceneGraphQuery,
} from './graph';

function scene() {
	const { ctx, library } = feast();
	return {
		storyId: ctx.story.id, revision: ctx.story.serverVersion, turn: ctx.story.currentTurn,
		entities: ctx.entities, entries: ctx.recentEntries, agreements: ctx.agreements, events: ctx.events,
		relationships: ctx.relationships!, beliefs: ctx.beliefs, links: library.links.map(row => reviewedLinkSchema.parse(row)),
	} satisfies SceneGraphInput;
}
const kin = { actorId: 'aureon', seedId: 'aureon', topics: ['mhea'], position: 709 };
const ask = (input: SceneGraphInput, changes: Partial<SceneGraphQuery> = {}) => buildSceneGraph(input).query({ ...kin, ...changes });
const inLaw = (input: SceneGraphInput, changes: Partial<SceneGraphQuery> = {}) =>
	ask(input, changes).paths.find(p => p.predicate === 'sibling-in-law');

describe('a graph rebuilt from the feast', () => {
	it('anchors the dated inference to both exact spans, not either marriage arrangement', () => {
		const input = scene();
		const graph = buildSceneGraph(input);
		expect(graph.review).toEqual([]);
		expect(sceneGraphSourceEntryIds(input)).toEqual(['feast_703', 'feast_705', 'feast_707']);
		expect(ask(input, { position: 706 }).paths).toEqual([]);
		expect(inLaw(input, { position: 707 })).toMatchObject({
			sourceId: 'aureon', targetId: 'mhea', label: 'sister-in-law',
			edges: [{ predicate: 'spouse', evidence: { id: 'cup', entryId: 'feast_707', start: 0 } },
				{ predicate: 'sibling', evidence: { id: 'sisters', entryId: 'feast_703', start: 0 } }],
		});
		for (const edge of inLaw(input)!.edges) {
			const { entryId, start, end } = edge.evidence;
			const passage = input.entries.find(e => e.id === entryId)!;
			expect(passage.content.slice(start, end)).toBe(input.links.find(l => l.id === edge.id)!.evidence.quote);
		}
		expect(ask(input).paths.filter(p => p.predicate === 'spouse').map(p => p.targetId)).toEqual(['aruaria']);
		expect(ask(input, { seedId: 'aruaria', topics: [] }).paths.map(p => p.predicate)).toEqual(expect.arrayContaining(['sibling', 'spouse']));
		expect(inLaw(input, { seedId: 'mhea', topics: ['family'] })?.label).toBe('sibling-in-law');
		expect(ask(input, { topics: ['marahai', 'wedding'] }).paths.find(p => p.targetId === 'fire'))
			.toMatchObject({ predicate: 'party', edges: [{ id: 'jade' }, { id: 'second' }] });
		expect(ask(input, { topics: ['candles'] }).paths.map(p => p.targetId)).toEqual(['aruaria']);
		expect(ask(input, { seedId: 'aruaria', actorId: 'mhea', topics: ['wedding'] }).paths.some(p => p.text.includes('Marahai'))).toBe(false);
	});

	it('rebuilds identically in reversed storage order, and never edits the supplied rows', () => {
		const input = scene();
		const previous = structuredClone(input);
		const snapshot = buildSceneGraph(input);
		const reversed = buildSceneGraph({ ...input, links: [...input.links].reverse(), entries: [...input.entries].reverse(),
			entities: [...input.entities].reverse() });
		expect(snapshot.links).toEqual(reversed.links);
		expect(snapshot.query(kin)).toEqual(reversed.query(kin));
		expect(input).toEqual(previous);
		input.links[0].status = 'revoked';
		input.entities[2].name = 'Changed elsewhere';
		expect(snapshot.query(kin)).toEqual(reversed.query(kin));
		expect(inLaw(input)).toBeUndefined();
	});

	it('applies the same half-open interval on every supporting edge and preserves old readings', () => {
		for (const index of [0, 1]) {
			const source = scene();
			const branch = structuredClone(source);
			Object.assign(branch.links[index], { status: 'closed', untilPosition: 713 });
			expect(inLaw(branch, { position: 712 })).toBeDefined();
			expect(inLaw(branch, { position: 713 })).toBeUndefined();
			expect(inLaw(source, { position: 713 })).toBeDefined();
			branch.links[index].status = 'revoked';
			expect(inLaw(branch, { position: 712 })).toBeUndefined();
			expect(inLaw(source)).toBeDefined();
		}
	});

	it('retires a withdrawn agreement even with an active tag, while keeping a dated historical link', () => {
		const input = scene();
		const link = input.links.find(row => row.id === 'second')!;
		const fire = (position: number) => ask(input, { position, topics: ['wedding'] }).paths.find(p => p.targetId === 'fire');
		expect(fire(709)).toBeDefined();
		input.agreements[0].terms += ' The proposal was later abandoned.';
		expect(fire(709)).toBeUndefined();
		Object.assign(link, { status: 'closed', untilPosition: 709 });
		expect(fire(708)).toBeDefined();
		expect(fire(709)).toBeUndefined();
	});

	it('rechecks canonical intervals on each hop of a frozen historical query', () => {
		for (const level of ['seed', 'intermediate', 'relation', 'event', 'entry']) {
			const input = scene();
			const row = level === 'seed' ? input.entities[0] : level === 'intermediate' ? input.entities[1]
				: level === 'relation' ? input.relationships[0] : level === 'event' ? input.events[0] : input.entries[5];
			row.metadata = { originalMetadata: { effectiveFromPosition: 708, effectiveToPosition: 709 } };
			const graph = buildSceneGraph({ ...input, position: 709 });
			const check = (position:number) => graph.query({ ...kin, position }).paths.some(p => p.predicate === 'sibling-in-law');
			row.metadata = { revoked: true };
			input.links.length = 0;
			expect([707,708,709,710].map(check), level).toEqual([false,true,false,false]);
		}
	});

	it('vetoes stale sources, future evidence, parallel scenes, uncommitted events and invalid actors', () => {
		for (const alter of [
			(i: ReturnType<typeof scene>) => { i.revision = 30; },
			(i: ReturnType<typeof scene>) => { i.turn = 353; },
			(i: ReturnType<typeof scene>) => { i.events[0].serverVersion = 32; },
			(i: ReturnType<typeof scene>) => { i.events[0].status = 'proposed'; },
			(i: ReturnType<typeof scene>) => { i.events[0].status = 'scheduled'; },
			(i: ReturnType<typeof scene>) => { i.events[0].type = 'agreement'; },
			(i: ReturnType<typeof scene>) => { i.events[0].visibility = 'secret'; },
			(i: ReturnType<typeof scene>) => { i.events[0].storyId = 'other'; },
			(i: ReturnType<typeof scene>) => { i.events[0].targetEntityIds = ['mhea']; },
			(i: ReturnType<typeof scene>) => { i.relationships[0].metadata = { nonCanon: true }; },
			(i: ReturnType<typeof scene>) => { i.relationships[0].type = 'allied-with'; },
			(i: ReturnType<typeof scene>) => { i.relationships.length = 0; },
			(i: ReturnType<typeof scene>) => { i.entries[5].content += i.entries[5].content; },
			(i: ReturnType<typeof scene>) => { i.entries[5].branchId = 'other'; },
			(i: ReturnType<typeof scene>) => { i.entries[5].metadata = { parallelPov: { character: 'Aruaria' } }; },
			(i: ReturnType<typeof scene>) => { i.entries[5].metadata = { originalMetadata: { visibility: 'secret' } }; },
			(i: ReturnType<typeof scene>) => { i.entries[5].content = 'No, this was only a betrothal.'; },
			(i: ReturnType<typeof scene>) => { i.entities[1].visibility = 'secret'; },
			(i: ReturnType<typeof scene>) => { i.entities[2].status = 'deleted'; },
			(i: ReturnType<typeof scene>) => { i.links[1].fromPosition = 702; },
			(i: ReturnType<typeof scene>) => { i.links.push(i.links[0]); },
			(i: ReturnType<typeof scene>) => { i.links[0].evidence.kind = 'entry'; i.links[0].evidence.id = 'feast_707'; },
		]) {
			const branch = scene();
			alter(branch);
			expect(inLaw(branch), String(alter)).toBeUndefined();
		}
		for (const id of ['sisters', 'feast_707', 'feast_706', 'cup', 'jade']) {
			expect(inLaw({ ...scene(), retractedSourceIds: [id] }), id).toBeUndefined();
		}
		const branch = scene();
		branch.events.push({ ...branch.events[0], id: 'fix', type: 'correction', metadata: { supersedesIds: ['cup'] } });
		expect(inLaw(branch)).toBeUndefined();
		branch.events[1].metadata.branchId = 'other';
		expect(inLaw(branch)).toBeDefined();
	});

	it('requires actor receipt on both hops, including public evidence', () => {
		const input = scene();
		for (const link of input.links) link.visibility = 'public';
		expect(ask(input, { actorId: 'guard' }).paths).toEqual([]);
		input.links[0].audienceIds.push('guard');
		expect(ask(input, { actorId: 'guard' }).paths.map(p => p.targetId)).toEqual(['aruaria']);
		input.links[1].audienceIds.push('guard');
		expect(inLaw(input, { actorId: 'guard' })).toBeDefined();
		expect(ask(input, { actorId: 'absent' }).paths).toEqual([]);
	});

	it('does not derive kinship from a free-text label or propagate friendship', () => {
		const input = scene();
		input.links.splice(1, 1);
		const row = input.relationships[0];
		row.metadata = { knownBy: ['aruaria', 'mhea'], knowledgeEvidence: input.entries[1].content };
		row.type = 'related-to';
		row.label = 'sisters';
		expect(buildSceneGraph(input).review).toContainEqual({ id: 'sisters', reason: 'untyped' });
		expect(inLaw(input)).toBeUndefined();
		row.type = 'allied-with';
		expect(inLaw(input)).toBeUndefined();
		row.type = 'sibling';
		expect(ask(input, { seedId: 'mhea', actorId: 'mhea' }).paths.some(p => p.predicate === 'sibling')).toBe(true);
		expect(inLaw(input)).toBeUndefined(); // no receipt of this relationship for Aureon
		row.type = 'parent';
		input.entries[1].content = 'Aruaria is the parent of Mhea.';
		row.metadata.knowledgeEvidence = input.entries[1].content;
		const reverse = ask(input, { seedId: 'mhea', actorId: 'mhea' }).paths.find(p => p.targetId === 'aruaria');
		expect(reverse).toMatchObject({ predicate: 'child', edges: [{ predicate: 'parent' }] });
		expect(reverse?.text).toContain('Mhea is Aruaria’s child');
	});

	it('requires both named endpoints and an actual witness in legacy relationship evidence', () => {
		const input = scene();
		input.links.shift();
		const entry = input.entries[5];
		const row = { ...input.relationships[0], id:'spousal', type:'spouse', sourceEntityId:'aureon',
			targetEntityId:'aruaria', sourceEntryIds:[entry.id] };
		input.relationships.push(row);
		const view = (text:string) => {
			entry.content = text;
			row.metadata = {knownBy: ['mhea'], knowledgeEvidence: text};
			return ask(input, { actorId: 'mhea', topics: ['family'] }).paths.map(path => path.predicate);
		};
		expect(view('Mhea watches as Aureon weds Aruaria.').sort()).toEqual(['sibling-in-law', 'spouse']);
		for (const text of ['Mhea does not know Aureon married Aruaria.',
			'Aureon weds Aruaria while Mhea guards a distant island, unaware.',
			'Mhea watches the feast before Aureon weds Aruaria elsewhere.',
			'Mhea will ask whether Aureon married Aruaria.', 'Mhea is on the dais.',
			'Mhea watches as Aureon greets Aruaria.', 'Mhea watches as Aureon weds Khiara.']) {
			expect(view(text), text).toEqual([]);
		}
	});

	it('accepts a missing revision only before the server stamps a reviewed mapping', () => {
		const { storyId, recordedRevision, ...draft } = scene().links[0];
		expect(reviewedLinkInputSchema.parse(draft)).toEqual(draft);
		expect(reviewedLinkSchema.safeParse(draft).success).toBe(false);
		for (const patch of [{ predicate: 'affection' }, { unknown: true }, { sourceId: draft.targetId },
			{ status: 'closed' }, { untilPosition: draft.fromPosition }, { audienceIds: [] }, { clause: 'opinion' }]) {
			expect(reviewedLinkSchema.safeParse({ storyId, recordedRevision, ...draft, ...patch }).success).toBe(false);
		}
	});
});

describe('selecting graph evidence', () => {
	it('does not inherit a private disclosure from another listener’s belief row', () => {
		const input = scene();
		const entry = input.entries.at(-1)!;
		const belief = 'the wedding will be delayed';
		entry.content = 'Aureon tells Aruaria that ' + belief + '.';
		const row = { ...input.events[0], id: 'rumour', sourceEntryIds: [entry.id], belief,
			believerEntityId: 'mhea', subjectEntityId: 'aureon', confidence: 0.5, visibility: 'secret',
			evidenceEventIds: [], sourceEventIds: [] };
		input.beliefs.push(row);
		const path = (actorId: string) => ask(input, { seedId: actorId, actorId, topics: ['wedding'] })
			.paths.find(p => p.predicate === 'belief');
		expect(path('mhea')).toBeUndefined();
		row.believerEntityId = 'aruaria';
		expect(path('aruaria')?.text).toContain(belief);
		expect(path('mhea')).toBeUndefined();
		entry.content = 'Aruaria suspects that ' + belief + '.';
		expect(path('aruaria')?.text).toContain(belief);
		entry.content = 'Mhea suspects that ' + belief + '.';
		expect(path('aruaria')).toBeUndefined();
	});

	it('independently verifies the exact quote and recipient, without disclosing the rest of the event', () => {
		const input = scene();
		const evidence = 'Mhea heard that two candles work.';
		const text = 'two candles work';
		const claim = { text, evidence, kind: 'learned', knownBy: ['mhea', 'guard'], sourceEntryIds: ['feast_709'] };
		const entry = input.entries.at(-1)!;
		entry.content += ' ' + evidence + ' PRIVATE SECRET';
		input.events.push({ ...input.events[0], id: 'notice', type: 'reveal', title: 'SECRET TITLE', body: 'SECRET BODY',
			sourceEntryIds: [entry.id], metadata: { actorClaims: [claim, { ...claim, kind: 'private_thought', text: 'SECRET' }] } });
		const query = (id: string) => ask(input, { actorId: id, seedId: id, topics: ['candles'] }).paths;
		const received = query('mhea').find(p => p.predicate === 'claim')!;
		expect(received.text).toContain(text);
		expect(JSON.stringify(received)).not.toMatch(/SECRET|guard|Mhea heard/);
		const { start, end } = received.edges[0].evidence;
		expect(entry.content.slice(start, end)).toBe(text);
		for (const id of ['guard', 'queen', 'aruaria', 'aureon']) expect(JSON.stringify(query(id))).not.toContain(text);
		claim.evidence = 'Mhea, guard: two candles work.';
		expect(JSON.stringify(query('mhea'))).not.toContain(text);
		claim.evidence = 'Vaeraerion sees Mhea react to the news that two candles work.';
		claim.kind = 'witnessed';
		entry.content = claim.evidence;
		expect(JSON.stringify(query('guard'))).not.toContain(text);
		expect(JSON.stringify(query('mhea'))).not.toContain(text);
	});

	it('keeps direction, counterevidence and uncertainty, dropping unapproved data before fan-out and ranking', () => {
		const input = scene();
		const entry = input.entries.at(-1)!;
		const add = (id: string, sourceId: string, targetId: string, predicate: ReviewedLink['predicate'], quote: string, privateOnly = false) => {
			entry.content += ' ' + quote;
			input.links.push({ ...input.links[0], sourceId, targetId, predicate, id, fromPosition: entry.position, topics: ['ships'],
				audienceIds: privateOnly ? ['guard'] : ['aruaria', 'aureon'], evidence: { kind: 'entry', id: entry.id, entryId: entry.id, quote } });
		};
		add('offer', 'aruaria', 'aureon', 'promised', 'Aruaria offered him her ship.');
		add('refusal', 'aruaria', 'aureon', 'boundary', 'Aruaria refused to tell him the secret.');
		add('doubt', 'aureon', 'aruaria', 'asked', 'Aureon asked, “Who has seen those ships?”');
		const q = { topics: ['ships'], maxChars: 420 };
		const before = ask(input, q);
		expect(before.paths.map(p => p.predicate)).toEqual(expect.arrayContaining(['asked', 'promised', 'boundary']));
		expect(before.paths.find(p => p.predicate === 'boundary')?.text).toContain('Aruaria → Aureon');
		expect(before.paths.find(p => p.predicate === 'asked')?.text).toContain('Aureon → Aruaria');
		for (let i = 0; i < 80; i++) add('hidden' + i, 'aureon', 'guard', 'action', 'SECRET ' + i + ' ships.', true);
		expect(ask(input, q).paths).toEqual(before.paths);
		for (let i = 0; i < 30; i++) add('heard' + i, 'aureon', 'guard', 'claim', 'Report ' + i + ' ships.');
		const after = ask(input, q);
		expect(after.excluded.fanout).toBeGreaterThan(0);
		expect(after.chars).toBe(after.paths.map(p => p.text).join('\n').length);
		expect(after.chars).toBeLessThanOrEqual(q.maxChars);
		expect(ask(input, { ...q, maxChars: 4 }).paths).toEqual([]);
	});
});

it('reaches a named port only via the approved office and beneficiary, with the truce and ship limits intact', () => {
	const input = scene();
	const entry = input.entries.at(-1)!;
	const office = 'Aureon heads House Zaldaerys.';
	const terms = 'Only House Zaldaerys ships owe no anchorage at Turrani during the truce.';
	entry.content += ' ' + office + ' ' + terms;
	input.entities.push({ ...input.entities[0], id: 'house', type: 'faction', name: 'House Zaldaerys' },
		{ ...input.entities[0], id: 'port', type: 'location', name: 'Turrani' });
	const seal = { ...input.agreements[0], id: 'charter', terms, parties: ['Crown of Leng', 'Turrani'], sourceEntryIds: [entry.id] };
	input.agreements.push(seal);
	const grant = { ...input.links[0], fromPosition: entry.position, topics: ['anchorage'], audienceIds: ['aureon'] };
	const agreement = { kind: 'agreement' as const, id: seal.id, entryId: entry.id, quote: terms };
	input.links.push({ ...grant, id: 'office', sourceId: 'aureon', predicate: 'heads', targetId: 'house',
		evidence: { kind: 'entry', id: entry.id, entryId: entry.id, quote: office } },
		{ ...grant, id: 'holder', sourceId: 'house', predicate: 'beneficiary', targetId: seal.id, evidence: agreement },
		{ ...grant, id: 'portCoverage', sourceId: seal.id, predicate: 'covers', targetId: 'port', evidence: agreement, clause: terms });
	const q = { topics: ['ships', 'anchorage', 'turrani'], targetIds: ['port'] };
	const route = () => ask(input, q).paths.find(p => p.targetId === 'port');
	expect(route()?.edges.map(e => e.predicate)).toEqual(['heads', 'beneficiary', 'covers']);
	expect(route()?.text).toContain(terms);
	expect(ask(input, { ...q, actorId: 'guard' }).paths).toEqual([]);
	expect(ask(input, { topics: ['ships', 'anchorage'], targetIds: ['hall_ma'] }).paths.some(p => p.targetId === 'port')).toBe(false);
	expect(ask(input, { topics: ['candles'] }).paths.some(p => p.targetId === 'port')).toBe(false);
	input.links.at(-2)!.predicate = 'party';
	expect(route()).toBeUndefined(); // beneficiary, not a treaty party
	input.links.at(-2)!.predicate = 'beneficiary';
	input.links.at(-2)!.audienceIds = ['guard'];
	expect(route()).toBeUndefined();
	input.links.at(-2)!.audienceIds = ['aureon'];
	seal.terms = 'The old severance was superseded. ' + terms;
	expect(route()?.text).toContain(terms);
	expect(route()?.text).not.toContain('severance');
	seal.terms = terms + ' This charter was later revoked.';
	expect(route()).toBeUndefined();
	seal.terms = terms;
	seal.status = 'superseded';
	expect(route()).toBeUndefined();
	seal.status = 'active';
	seal.terms = 'A later charter narrows the covered ports.';
	expect(route()).toBeUndefined();
});
