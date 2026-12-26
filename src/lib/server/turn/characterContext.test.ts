import { describe, expect, it } from 'vitest';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';
import { capture, coast, compact } from '../evals/gmContinuity';
import type { TurnContext } from './context';
import { buildTurnPrompt } from './promptPacket';
import { normalizeCharacterCard, renderCharacterCard } from './characterContext';
import { chapterCharacterContextPatch } from '$lib/server/jobs/processor';

const now = '2026-10-10T00:00:00.000Z';
const row = <T extends Record<string, unknown>>(value: T) => ({ serverVersion: 1, createdAt: now, updatedAt: now, ...value });
const character = (id: string, name: string, state: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => row({
	id, storyId: 'story_cards', type: 'character', name, description: `${name} of the harbor.`, status: 'active', visibility: 'player_known',
	state, metadata, sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [] });
const packet = (query: string): RetrievedMemoryPacket => ({ storyId: 'story_cards', query, packet: '', nodes: [], tokenEstimate: 0, retrievalDebug: [], retrievalTrace: [] });

const LONG_VOICE = 'Speaks in clipped harbor cant, swallows the ends of words when angry, never raises her voice, answers questions with questions, and calls everyone "tidewalker" until they have earned a name. She counts coins aloud in Low Valyrian when she is stalling, and she will not swear oaths on gods she does not keep.';
const LONG_PERSONALITY = 'Patient, observant and fiercely independent; she trades favours rather than coin and remembers every debt. Loyal to her granddaughter above any house, distrustful of magistrates, generous to sailors, and quietly ashamed of the bargain that bought her villa. She tests strangers with small kindnesses and judges them by what they do with them.';

function scene(): TurnContext {
	return {
		story: row({ id: 'story_cards', clientStoryId: null, title: 'Harbor Cards', description: '', genre: 'fantasy', mode: 'adventure',
			settings: { playerEntityId: 'pc_aurion' }, headerPrompt: null, currentLocationId: 'loc_quay', metadata: {} }),
		recentEntries: [
			row({ id: 'entry_1', storyId: 'story_cards', type: 'user_action', content: 'I wait on the quay.', position: 1, parentId: null, branchId: null, metadata: {} }),
			row({ id: 'narration_1', storyId: 'story_cards', type: 'narration', content: 'Maera Belaerys and Corlys stand on the quay beside you.', position: 2, parentId: 'entry_1', branchId: null, metadata: {} }),
		],
		entities: [
			row({ id: 'loc_quay', storyId: 'story_cards', type: 'location', name: 'The quay', description: 'Wet stone.', status: 'active', visibility: 'player_known', state: { current: true }, metadata: {}, sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [] }),
			character('pc_aurion', 'Aurion Belaerys', { present: true }),
			character('npc_maera', 'Maera Belaerys', { present: true, personality: LONG_PERSONALITY, speechStyle: LONG_VOICE, appearance: 'Silver hair, salt-stained robes.',
				knownFacts: ['The harbor watch changes at dusk.'], eventMemory: { saw: ['Saw the magistrate burn the ledger.'] } }),
			character('npc_corlys', 'Corlys', { present: true, voice: 'Gruff.' }),
		],
		factions: [], factionMemberships: [], factionResources: [], factionGoals: [], factionProjects: [], agreements: [], threads: [], events: [],
		beliefs: [], facts: [], patchProposals: [], continuityWarnings: [], chapters: [], arcs: [], sagas: [],
		gmBrief: { storyId: 'story_cards', currentTurn: 4, currentWorldTime: null, dueEvents: [], recentEvents: [], scheduledEvents: [],
			npcEvents: [{ npcEntityId: 'npc_maera', eventIds: ['event_poison'], summary: 'The magistrate plans to poison Maera at the feast', visibility: 'secret' }] },
	} as unknown as TurnContext;
}

describe('character contract in turn context', () => {
	it('projects Markdown personality once and omits an indivisible over-budget condition', () => {
		const boundary = 'Never mistakes silence for consent.';
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', {
			personality: `### Under pressure\n- ${boundary}\n\n- May accept the deal ${'after checking the ledger '.repeat(12)}but never without witnesses.`,
		}) });
		const result = renderCharacterCard(card, { tier: 'scene', view: 'narrator' });
		expect(result.text).toContain(`[Personality]: Under pressure: - ${boundary}`);
		expect(result.text.split(boundary)).toHaveLength(2);
		expect(result.text).not.toMatch(/\[Play\]|May accept the deal/);
		expect(result.text.length).toBeLessThanOrEqual(1400);
	});

	it.each([
		{ size: 'fitting', witness: 'a witness ', voice: '- Names the informant. Exception: Never when a witness is near.' },
		{ size: 'overflowing', witness: 'any witness or suspicious stranger '.repeat(8), voice: '[more authored text omitted]' },
	])('keeps the $size list cue with its indented exception', ({ witness, voice }) => {
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', {
			speechStyle: `- Names the informant.\n  ### Exception\n  Never when ${witness}is near.`,
		}) });
		const result = renderCharacterCard(card, { tier: 'scene', view: 'narrator' });
		expect(result.text.split('\n').find(line => line.startsWith('[Voice]:'))).toBe(`[Voice]: ${voice}`);
	});

	it.each(['*', '_'])('renders personality with %s emphasis only once', marker => {
		const personality = `${marker}Never${marker} betray a source.`;
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', { personality }) });
		const result = renderCharacterCard(card, { tier: 'scene', view: 'narrator' });
		expect(result.text).toContain(`[Personality]: ${personality}`);
		expect(result.text.split(personality)).toHaveLength(2);
		expect(result.text).not.toContain('[Play]');
	});

	it.each(['*', '_'])('omits an over-budget voice cue with %s emphasis rather than clipping its condition', marker => {
		const speechStyle = `${marker}Quietly${marker} reads ${'the long and intricate details of the case '.repeat(4)}to the guards only if the informant consents.`;
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', { speechStyle }) });
		const result = renderCharacterCard(card, { tier: 'scene', view: 'narrator' });
		expect(result.text.split('\n').find(line => line.startsWith('[Voice]:'))).toBe('[Voice]: [more authored text omitted]');
	});

	it('keeps ordinary underscore identifiers on the plain legacy path', () => {
		const personality = 'Protects the harbor_watch_ledger and source__record__id.';
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', { personality }) });
		const result = renderCharacterCard(card, { tier: 'scene', view: 'narrator' });
		expect(result.text).toContain(`[Personality]: ${personality}`);
		expect(result.text).toContain('[Play]: Use the personality above');
		expect(result.text.split(personality)).toHaveLength(2);
	});

	it('keeps plain legacy whitespace, aliases and Play behavior', () => {
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', { personality: 'Patient.\n  Never rash.' }) });
		const result = renderCharacterCard(card, { tier: 'scene', view: 'actor' });
		expect(result.text).toContain('[Personality]: Patient. Never rash.');
		expect(result.text).toContain('[Play]: Use the personality above');
		expect(result.text.split('Patient. Never rash.')).toHaveLength(2);
		expect(renderCharacterCard(normalizeCharacterCard({ entity: character('v', 'Vale', { speech_style: 'Quietly.' }) }),
			{ tier: 'scene', view: 'actor' }).text).toContain('[Voice]: Quietly.');
	});

	it.each([true, false])('keeps long signals distinct on the wire (with personality: %s)', async withPersonality => {
		const profiles = [
			{ personality: 'A wary broker who never takes a smiling stranger at their word.', goal: 'Do not sell the pier, even if the council offers to clear the debt.' },
			{ personality: 'A gregarious host who draws even the quietest guest into conversation.', goal: 'Sell the pier before winter, but only if the crew can stay employed.' },
		];
		for (const index of [0, 1]) {
			const ctx = scene();
			for (const [i, id] of ['npc_maera', 'npc_corlys'].entries()) {
				const profile = profiles[i ? 1 - index : index];
				ctx.entities.find(row => row.id === id)!.state = { present: true, goal: profile.goal,
					personality: withPersonality ? `${profile.personality} Keeps track of the tides.` : '' };
			}
			const { text, packet } = await capture(ctx, { ...compact, presentNpcIds: ['npc_maera', 'npc_corlys'] }, 'I ask Maera Belaerys about the pier.');
			const expected = withPersonality ? profiles[index].personality : profiles[index].goal;
			const speaker = packet.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
			const cue = speaker.split('\n').find(line => line.startsWith('[Play]:'))!;
			if (withPersonality) {
				expect(cue).toContain('Use the personality above');
				expect(cue).not.toContain(expected);
				expect(speaker).toContain(`[Personality]: ${expected} Keeps track of the tides.`);
			} else expect(cue).toContain(expected);
			expect(cue).not.toContain('Keeps track');
			expect(text).toContain(cue);
		}
	});

	it('keeps authored temperament and voice separate from mood and lasting developments', () => {
		const record = character('m', 'Mara', { personality: 'Patient. Never rash.', speechStyle: 'Clipped harbor cant.',
			emotionalState: 'Angry tonight', developments: ['Swore loyalty to the harbor guild.'] });
		const card = normalizeCharacterCard({ entity: record });
		const { text } = renderCharacterCard(card, { tier: 'addressed', view: 'narrator' });
		expect(text.split('\n')).toEqual(expect.arrayContaining(['[Personality]: Patient. Never rash.', '[Voice]: Clipped harbor cant.',
			'[Current emotional state: Angry tonight]', '[Developments]: Swore loyalty to the harbor guild.']));
		expect(text).not.toContain('[Play]');
		expect(record.state.personality).toBe('Patient. Never rash.');
	});

	it('points back to an indivisible long condition rather than asserting a partial goal', () => {
		const goal = 'Do not sell the pier to the council or its agents under any circumstances unless the crew has secured permanent berths.';
		const card = normalizeCharacterCard({ entity: character('m', 'Mara', { goal }) });
		const { text } = renderCharacterCard(card, { tier: 'addressed', view: 'actor' });
		expect(text).toContain(`[Goals]: ${goal}`);
		expect(text).toContain('[Play]: See full Goals starting “Do not sell the pier…”');
	});

	it('reserves the entire omission note on a nearly full addressed card', () => {
		const card = normalizeCharacterCard({ entity: { id: 'm', name: 'Mara', state: {
			personality: 'p'.repeat(1200), speechStyle: 's'.repeat(900), goal: 'g'.repeat(500),
			developments: ['d'.repeat(357)], bio: 'b'.repeat(900), appearance: 'a'.repeat(500),
			currentAction: 'c'.repeat(120), dialogueExamples: ['One for the tide.'],
		} }, affiliations: ['f'.repeat(300)] });
		const result = renderCharacterCard(card, { tier: 'addressed', view: 'actor' });
		expect(result.text.length).toBeLessThanOrEqual(4200);
		expect(result.includedSections).toEqual(expect.arrayContaining(['Personality', 'Voice', 'Goals', 'Developments', 'Current state', 'Dialogue examples']));
		expect(result.text).toContain('One for the tide.');
		expect(result.text).toContain(`[Omitted for context budget: ${result.omittedSections.join(', ')}]`);
	});

	it('keeps short authored samples as style only, ahead of biography under pressure', async () => {
		const ctx = scene();
		const state = { present: true, speechStyle: 'Counts in couplets.', dialogueExamples: [
			'Long monologue '.repeat(100), 'Two for the tide.', 'Three for the sea.', 'Four for the shore.', 'Fifth sample.',
		] };
		ctx.entities.find(row => row.id === 'npc_maera')!.state = state;
		const { text, packet } = await capture(ctx, { ...compact, presentNpcIds: ['npc_maera'] }, 'I ask Maera Belaerys about the ledger.');
		for (const body of [text, packet.dialogueActorCards.find(card => card.id === 'npc_maera')!.text]) {
			expect(body).toContain('style only, not events');
			expect(body).toContain('Two for the tide.');
			expect(body).toContain('Four for the shore.');
			expect(body).not.toMatch(/Fifth sample|Long monologue/);
		}
		const card = normalizeCharacterCard({ entity: character('m', 'Maera', { ...state,
			personality: 'Patient. '.repeat(150), bio: 'Old biography. '.repeat(80), developments: ['New work. '.repeat(100)],
			goals: ['New goal. '.repeat(60)], knownFacts: ['Known. '.repeat(50), 'Observed. '.repeat(50)],
			eventMemory: { saw: ['Witnessed. '.repeat(32)], did: ['Worked. '.repeat(42)] },
		}) });
		const dense = renderCharacterCard(card, { tier: 'addressed', view: 'actor' });
		expect(dense.text.slice(0, 2200)).toContain('Two for the tide.');
		expect(dense.includedSections).toContain('Remembered continuity');
		expect(dense.omittedSections).toContain('Biography');
		expect(dense.text.length).toBeLessThanOrEqual(4200);
	});

	it('follows the evidence, not the name, in a crowded request with the same action', async () => {
		const voices = [
			{ personality: 'Blunt', pressures: ['A debt falls due'] },
			{ personality: 'Deferential', speechStyle: 'Soft questions', mannerisms: ['Pauses before names'] },
		];
		for (const index of [0, 1]) {
			const ctx = coast();
			for (const entry of ctx.recentEntries) {
				if (entry.type === 'narration') entry.content = `Ledger ${entry.position}. ` + ' copper'.repeat(330);
			}
			const mara = ctx.entities.find(row => row.id === 'mara')!;
			mara.state = { ...mara.state, ...voices[index] };
			const others = ['Silas', 'Denna', 'Toma', 'Rhea', 'Quill'];
			for (const name of others) ctx.entities.push({ ...mara, id: name, name, description: name,
				state: { present: true, ...(name === 'Silas' ? voices[1 - index] : {}) } });
			const { text, packet } = await capture(ctx, { ...compact, recentDialogueTurns: 6, presentNpcIds: [...others, 'mara'] }, 'I ask Mara what she wants.');
			const speaker = packet.dialogueActorCards.find(card => card.id === 'mara')!.text;
			for (const body of [speaker, text]) {
				expect(body).toContain(`[Personality]: ${voices[index].personality}`);
				expect(body).toContain(index ? '[Voice]: Soft questions | mannerisms: Pauses before names' : '[Play]: Use the personality above');
			}
			expect(speaker).not.toContain(voices[1 - index].personality);
			expect(speaker).not.toContain(index ? '[Play]' : 'Soft questions');
			const dialogue = JSON.parse(text).messages.filter((m: { role: string }) => ['user', 'assistant'].includes(m.role));
			expect(dialogue.slice(0, -1)).toEqual(ctx.recentEntries.slice(-12).map(row => ({
				role: row.type === 'narration' ? 'assistant' : 'user', content: row.content,
			})));
		}
	});

	it.each([
		{ fields: { emotionalState: 'Relieved', currentAction: 'Pouring tea' }, cue: 'Relieved' },
		{ fields: { currentDisposition: 'Guarded' }, cue: 'Guarded' },
		{ fields: { relationship: 'Estranged friend' }, cue: 'Estranged friend' },
		{ fields: { pressures: ['Rent due'] }, cue: 'Rent due' },
		{ fields: { goals: ['Keep the lease'] }, cue: 'Keep the lease' },
		{ fields: { currentAction: 'Sorting coins', rank: 'Captain', appearance: 'Stern brow' }, cue: '' },
		{ fields: {}, cue: '' },
	])('uses only personal signals for a sparse card: $fields', async ({ fields, cue }) => {
		const ctx = scene();
		ctx.entities.find(row => row.id === 'npc_maera')!.state = { present: true, ...fields };
		const { text, packet } = await capture(ctx, { ...compact, presentNpcIds: ['npc_maera'] }, 'I sit beside Maera Belaerys.');
		const speaker = packet.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
		for (const body of [speaker, text]) {
			if (cue) expect(body).toContain(`[Play]: ${cue}`);
			else expect(body).not.toContain('[Play]');
		}
		expect(speaker).not.toMatch(/poison|\[Voice\]/);
	});

	it.each(['Maera Belaerys', 'The Weaver'])('sends legacy speech style for %s without sharing private evidence', async name => {
		const ctx = scene();
		const state = { present: true, aliases: ['The Weaver'], speech_style: 'Counts in couplets.', dialogueExamples: ['Two for the tide.'] };
		ctx.entities.find(row => row.id === 'npc_maera')!.state = state;
		ctx.recentEntries[0].metadata = { actionType: 'think' };
		ctx.recentEntries[0].content = 'PRIVATE_DOUBT';
		const result = await capture(ctx, { ...compact, presentNpcIds: ['npc_maera', 'npc_corlys'] }, `I ask ${name} about the ledger.`);
		const speaker = result.packet.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
		expect(result.text).toContain('[secret narrator-only] linked: The magistrate plans to poison');
		expect(speaker).not.toMatch(/PRIVATE_DOUBT|poison|Gruff/);
		for (const text of [result.text, speaker]) {
			expect(text).toContain('[Voice]: Counts in couplets.');
			expect(text).toContain('Two for the tide.');
		}
		expect(normalizeCharacterCard({ entity: character('m', name, state) }).provenance['voice.guidance']).toBe('state.speech_style');
	});

	it("keeps the addressed character's full personality and voice through context assembly", () => {
		const action = 'I ask Maera Belaerys what she wants for the ledger.';
		const prompt = buildTurnPrompt(scene(), packet(action), 'entry_current', { playerAction: action, presentNpcIds: ['npc_maera', 'npc_corlys'] });
		const narratorCard = prompt.prompt.split('Character npc_maera / Maera Belaerys')[1] ?? '';
		expect(narratorCard).toContain(LONG_VOICE);
		expect(narratorCard).toContain(LONG_PERSONALITY);
		const speakerCard = prompt.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
		expect(speakerCard).toContain(LONG_VOICE);
	});

	it('keeps secret GM links out of the NPC packet while the narrator still sees them labelled', () => {
		const action = 'I ask Maera Belaerys about the feast.';
		const prompt = buildTurnPrompt(scene(), packet(action), 'entry_current', { playerAction: action, presentNpcIds: ['npc_maera'] });
		expect(prompt.prompt).toContain('[secret narrator-only] linked: The magistrate plans to poison Maera at the feast');
		const speakerCard = prompt.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
		expect(speakerCard).not.toContain('poison');
		expect(speakerCard).toContain('saw: Saw the magistrate burn the ledger.');
	});

	it('never turns a secret event or a private thought aimed at a character into that character\'s memory', () => {
		const event = (id: string, visibility: string, metadata: Record<string, unknown> = {}) => ({ id, title: id, body: `${id} body`, visibility, metadata,
			actorEntityIds: ['npc_magistrate'], targetEntityIds: ['npc_maera'], status: 'committed', type: 'action' });
		const patch = chapterCharacterContextPatch({ entityId: 'npc_maera', currentState: {}, digest: { summary: '' } as never,
			events: [event('poison_plot', 'secret'), event('private_thought', 'player_known', { actionType: 'think' }), event('public_toast', 'public')] as never });
		expect(patch?.saw.join(' ')).toContain('public_toast');
		expect(patch?.saw.join(' ')).not.toContain('poison_plot');
		expect(patch?.saw.join(' ')).not.toContain('private_thought');
	});

	it('names omitted sections instead of presenting a partial card as complete', () => {
		const long = (word: string) => `${word} `.repeat(60).trim();
		const card = normalizeCharacterCard({ affiliations: [long('guild'), long('house')], entity: { id: 'npc_long', name: 'Long', description: long('harbor'),
			state: { personality: long('calm'), speechStyle: long('soft'), appearance: long('tall'), goals: [long('profit')], bio: long('born'),
				currentAction: long('mending'), emotionalState: long('wary'), currentDisposition: long('guarded'), rank: long('captain'),
				knownFacts: [long('fact'), long('rumor')], eventMemory: { did: [long('did')], saw: [long('saw')], knew: [long('knew')] } } } });
		const rendered = renderCharacterCard(card, { tier: 'scene', view: 'actor' });
		expect(rendered.text.length).toBeLessThanOrEqual(1800 + 'Character npc_long / Long'.length);
		expect(rendered.omittedSections.length).toBeGreaterThan(0);
		expect(rendered.text).toContain(`[Omitted for context budget: ${rendered.omittedSections.join(', ')}]`);
		expect(rendered.includedSections).toEqual(expect.arrayContaining(['Personality', 'Voice']));
	});

	it('leads with the durable drive and the newest scene aim, not the oldest goals', () => {
		const card = normalizeCharacterCard({ entity: { id: 'npc_varys', name: 'Varys', state: { personality: 'Patient.',
			motivations: ['See the King crowned'], goals: ['Old errand', 'Older errand', 'See the ships off'] } } });
		expect(renderCharacterCard(card, { tier: 'scene', view: 'actor' }).text).toContain('[Goals]: See the King crowned; See the ships off');
	});

	it('adapts legacy metadata aliases with provenance and leaves the stored record untouched', () => {
		const metadata = { speechStyle: 'Old voice', bio: 'Imported biography', npcEventMemory: { knew: ['Knew the old pact.'] }, aliases: ['The Widow'] };
		const snapshot = structuredClone(metadata);
		const card = normalizeCharacterCard({ entity: { id: 'npc_import', name: 'Imported', state: {}, metadata } });
		expect(card).toMatchObject({ contractVersion: 1, voice: { guidance: 'Old voice' }, identity: { biography: 'Imported biography' }, aliases: ['The Widow'],
			knowledge: { memories: [{ kind: 'knew', text: 'Knew the old pact.' }] } });
		expect(card.provenance).toMatchObject({ 'voice.guidance': 'metadata.speechStyle', 'identity.biography': 'metadata.bio', 'knowledge.memories': 'metadata.eventMemory' });
		expect(metadata).toEqual(snapshot);
	});
});

describe('story developments on character cards', () => {
	it('shows the newest developments that fit, after the authored bio', () => {
		const developments = Array.from({ length: 10 }, (_, index) => `Development ${index + 1} happened at the harbor.`);
		const entity = character('npc_dev', 'Mira', { bio: 'Raised behind the Black Walls.', personality: 'Patient.', developments });
		const scene = renderCharacterCard(normalizeCharacterCard({ entity }), { tier: 'scene', view: 'narrator' }).text;
		expect(scene).toContain('[bio]: Mira of the harbor.; Raised behind the Black Walls.');
		expect(scene).toContain('[Developments]: ');
		expect(scene).toContain('Development 10 happened at the harbor.');
		expect(scene).not.toContain('Development 1 happened');
		const addressed = renderCharacterCard(normalizeCharacterCard({ entity }), { tier: 'addressed', view: 'narrator' }).text;
		expect(addressed).toContain('Development 1 happened at the harbor.; Development 2');
	});
});
