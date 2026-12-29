import { describe, expect, it } from 'vitest';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';
import type { TurnContext } from './context';
import { buildTurnPrompt, preparedNarratorRules, renderCanonTimeline, unchapteredDialogueEntries } from './promptPacket';
import { BUILT_IN_NARRATIVE_PRESET, DICE_ROLL_INSTRUCTION } from './narrativePreset';
import type { PreparedTurnContext } from './turnContext';
import { applyNarrativePromptOverride } from '$lib/services/ai/context/gmAuthority';
import { buildArcMemoryFields } from '$lib/server/jobs/processor';
import { applyPromptContextBudget } from './orchestrator';
import { capture, compact } from '../evals/gmContinuity';
import { parseCharacterMarkdown } from '$lib/utils/characterMarkdown';
import { countTokens } from '$lib/utils/tokens';
import { MAX_RECENT_DIALOGUE_TOKENS } from '$lib/services/memorySettings';
import { buildContextSelection } from './promptReceipt';
import { strategicWorldFrameSchema } from '$lib/services/ai/sdk/schemas/strategicWorldBrain';

const now = '2026-06-30T00:00:00.000Z';

function row<T extends Record<string, unknown>>(value: T): T & { serverVersion: number; createdAt: string; updatedAt: string } {
	return { serverVersion: 1, createdAt: now, updatedAt: now, ...value } as T & { serverVersion: number; createdAt: string; updatedAt: string };
}

function entity(
	id: string,
	type: string,
	name: string,
	description: string,
	state: Record<string, unknown> = {},
	metadata: Record<string, unknown> = {},
) {
	return row({
		id,
		storyId: 'story_test',
		type,
		name,
		description,
		status: 'active',
		visibility: 'player_known',
		state,
		metadata,
		sourceEntryIds: [],
		sourceEventIds: [],
		sourcePatchIds: [],
	});
}

function packet(query = ''): RetrievedMemoryPacket {
	return {
		storyId: 'story_test',
		query,
		packet: '',
		nodes: [],
		tokenEstimate: 0,
		retrievalDebug: [],
		retrievalTrace: [],
	};
}

function context(): TurnContext {
	const unrelated = Array.from({ length: 14 }, (_, index) =>
		entity(`npc_history_${index}`, 'character', `Aegon ${index} Targaryen`, `Historical dragon king ${index}.`, { present: true }),
	);
	return {
		story: row({
			id: 'story_test',
			clientStoryId: null,
			title: 'Character Context Test',
			description: 'A test story.',
			genre: 'fantasy',
			mode: 'adventure',
			settings: null,
			headerPrompt: null,
			currentLocationId: 'loc_study',
			metadata: {},
		}),
		recentEntries: [
			row({
				id: 'entry_1',
				storyId: 'story_test',
				type: 'user_action',
				content: 'I ask Maera about Volantis.',
				position: 1,
				parentId: null,
				branchId: null,
				metadata: {},
			}),
			row({
				id: 'narration_1',
				storyId: 'story_test',
				type: 'narration',
				content: '[ Time 7:55 PM | Villa of the Sun - Maera Belaerys\'s private study ] Maera Belaerys stands by the map. The room is empty except for the old woman and Aurion.',
				position: 2,
				parentId: 'entry_1',
				branchId: null,
				metadata: {},
			}),
		],
		entities: [
			entity('loc_study', 'location', 'Maera Belaerys private study', 'A quiet study.', { current: true }),
			entity('pc_aurion', 'character', 'Aurion Belaerys', 'The player character.', { relationship: 'self', present: true }),
			entity('npc_maera', 'character', 'Maera Belaerys', 'The relevant grandmother.', { present: true }),
			entity('npc_addam', 'character', 'Addam Velaryon', 'A dead historical dragonseed.', { present: true }),
			...unrelated,
		],
		factions: [],
		factionMemberships: [],
		factionResources: [],
		factionGoals: [],
		factionProjects: [],
		agreements: [],
		threads: [],
		events: [],
		beliefs: [],
		facts: [],
		patchProposals: [],
		continuityWarnings: [],
		chapters: [],
		arcs: [],
		sagas: [],
		gmBrief: null,
	} as unknown as TurnContext;
}

describe('server turn prompt character context', () => {
	it.each([undefined, 6800])('only removes generated parallel POV tool/check rules (target %s)', continuityTarget => {
		const ctx = context();
		const custom = `Keep my literal prose.\n\n${DICE_ROLL_INSTRUCTION}`;
		const preset = { use: {} as NonNullable<PreparedTurnContext['narrativePresetUse']>, document: {
			...BUILT_IN_NARRATIVE_PRESET, sections: [...BUILT_IN_NARRATIVE_PRESET.sections, {
				kind: 'text' as const, id: 'authored-checks', label: 'Authored', template: custom, enabled: true, literal: true,
			}],
		} };
		const options = { continuityTarget, narrativePreset: preset };
		const ordinary = buildTurnPrompt(ctx, packet('I watch.'), 'current', options);
		const pov = buildTurnPrompt(ctx, packet('recall evidence'), 'current', { ...options, playerAction: '/pov Maera: Watch.' });
		expect(ordinary.system.split(DICE_ROLL_INSTRUCTION)).toHaveLength(3);
		expect(pov.system.split(DICE_ROLL_INSTRUCTION)).toHaveLength(2);
		expect(pov.system).toContain(custom);
		expect(pov.system).not.toMatch(/Ask JEV|enabled tools|uncertain ones roll/);
		expect(pov.dynamicPrompt).toContain('Requested POV character: Maera.');
	});

	it('keeps cached context and history splits aligned after switching generated check rules', () => {
		const prompt = buildTurnPrompt(context(), packet('I watch.'), 'current');
		const system = prompt.system;
		const prepare = (override: string | null = null) => {
			const prefix = applyNarrativePromptOverride(system, override);
			const start = prefix.length + '\n\nREFERENCE'.length;
			const end = start + 'TIMELINE'.length;
			return { prompt, oocMode: false, narrativePresetUse: null, narrativeService: { systemPromptOverride: override } as PreparedTurnContext['narrativeService'],
				narrativeSystem: `${prefix}\n\nREFERENCETIMELINEWORLD`, narrativeSystemCacheBoundary: end,
				narrativeSystemCacheBoundaries: [start, end], narrativeSystemHistory: { start, end, splits: [start, end] } };
		};
		const original = prepare();
		expect(preparedNarratorRules(original, null)).toBe(original);
		const revised = preparedNarratorRules(original, 'decidedCheck');
		expect(revised.narrativeSystem).not.toMatch(/\{\{check:|Ask JEV/);
		const [start, end] = revised.narrativeSystemCacheBoundaries;
		expect(revised.narrativeSystem.slice(start, end)).toBe('TIMELINE');
		expect(revised.narrativeSystem.slice(revised.narrativeSystemCacheBoundary)).toBe('WORLD');
		expect(revised.narrativeSystemHistory).toEqual({ start, end, splits: [start, end] });
		const authored = `Leave this exact string: ${DICE_ROLL_INSTRUCTION}`;
		const override = preparedNarratorRules(prepare(authored), 'parallel');
		expect(override.narrativeSystem.startsWith(authored + '\n\n')).toBe(true);
		expect(override.narrativeSystem).not.toMatch(/Ask JEV|uncertain ones roll/);
	});

	it('projects relevant faction canon once without varying the Classic cache prefix by action', () => {
		const ctx = context();
		const local = entity('entity_lantern', 'faction', 'Lantern Guild', `The guild issues harbor licenses. ${'OLD_GUILD_DETAIL '.repeat(50)}`);
		const remote = entity('entity_reef', 'faction', 'Reef Assembly', 'Only the assembly can close the reef.');
		ctx.entities.push(local, remote);
		ctx.factions = [local, remote].map((record, i): TurnContext['factions'][number] => row({
			id: `faction_${i}`, storyId: 'story_test', entityId: record.id, name: record.name, goals: [], resources: {},
			territoryIds: i ? [] : ['loc_study'], memberEntityIds: [], allies: [], enemies: [], pressure: 0,
			metadata: {}, sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [],
		}));
		ctx.factionResources = [row({ id: 'ships', storyId: 'story_test', factionId: 'faction_0', kind: 'ships', name: 'Ships', amount: 37,
			status: 'available', locationId: null, visibility: 'public', metadata: { holding: true },
			sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [],
		})];
		const build = (action: string) => buildTurnPrompt(ctx, packet(action), 'entry_current', { playerAction: action, appendOnlyDialogue: true });
		const quiet = build('I wait in silence.');
		const asked = build('I ask about the Reef Assembly.');
		expect(quiet.prompt).not.toContain('Only the assembly can close the reef.');
		expect(asked.dynamicPrompt).toContain('Only the assembly can close the reef.');
		expect(asked.stableContext).toBe(quiet.stableContext);
		expect(quiet.prompt.match(/The guild issues harbor licenses/g)).toHaveLength(1);
		expect(quiet.prompt.match(/37 ships/gi)).toHaveLength(1);
		expect(quiet.contextRecords.filter(record => record.kind === 'factionSheets').map(record => record.id)).toEqual(['faction_0']);
	});

	it.each([undefined, 8000])('projects only a uniquely resolved POV (target %s)', continuityTarget => {
		const ctx = context();
		ctx.entities.push(entity('mira_flint', 'character', 'Mira Flint', '', {
			aliases: ['Harbor Envoy'], currentLocationId: 'remote_pier', goals: ['REMOTE_MIRA_GOAL'],
		}), entity('remote_pier', 'location', 'Remote Pier', 'REMOTE_PIER_MARKER'));
		const send = (character: string) => {
			ctx.scenePov = { character, direction: 'travel before dawn' };
			const query = `/pov ${character}: travel before dawn`;
			const prompt = buildTurnPrompt(ctx, packet(query), 'current', { playerAction: query, continuityTarget });
			return [prompt.prompt, ...prompt.messages.map(message => message.content)].join('\n');
		};
		expect(send('Mira')).toContain('REMOTE_PIER_MARKER');
		ctx.entities.push(entity('mira', 'character', 'Mira', '', { currentLocationId: 'loc_study', goals: ['PRIMARY_MIRA_GOAL'] }));
		expect(send('Mira')).not.toMatch(/REMOTE_PIER_MARKER|REMOTE_MIRA_GOAL|PRIMARY_MIRA_GOAL/);
		expect(send('Unknown')).not.toMatch(/REMOTE_PIER_MARKER|REMOTE_MIRA_GOAL|PRIMARY_MIRA_GOAL/);
		for (const label of ['Mira Flint', 'Harbor Envoy']) expect(send(label)).toContain('REMOTE_PIER_MARKER');
	});

	it('anchors remote POV in the actor’s canonical scene without primary or stale scene material', () => {
		const ctx = context();
		const actor = ctx.entities.find(record => record.id === 'npc_maera')!;
		actor.state = { currentLocationId: 'loc_pier', currentLocation: 'New Pier', goals: ['Count the empty berths.'] };
		ctx.scenePov = { character: actor.name, direction: null };
		ctx.sceneLocationId = 'loc_study';
		Object.assign(ctx.story, { currentLocationSpot: 'PRIMARY_WINDOW_MARKER' });
		const player = ctx.entities.find(record => record.id === 'pc_aurion')!;
		player.state = { ...(player.state as Record<string, unknown>), currentAction: 'PRIMARY_ACTION_MARKER' };
		ctx.entities.push(entity('loc_pier', 'location', 'New Pier', 'Mooring posts line the pier.'),
			entity('local_gear', 'item', 'PRIMARY_SATCHEL_MARKER', '', { ownerId: 'pc_aurion', current: true }),
			entity('pier_gear', 'item', 'Brass sounding weight', '', { ownerId: actor.id }));
		ctx.recentEntries.push(row({ ...ctx.recentEntries[1], id: 'stale_pov', parentId: null, position: 3,
			content: '[ Time 7:56 PM | Location: Old Quarry ] STALE_QUARRY_BEAT.', metadata: { parallelPov: ctx.scenePov } }));
		ctx.agreements = [row({ id: 'local_deal', parties: ['pc_aurion'], terms: 'PRIMARY_DEAL_MARKER',
			category: 'oath', status: 'active', secrecy: 'public' }), row({ id: 'pier_deal', parties: [actor.id],
			terms: 'Pay the pier watch at dawn.', category: 'oath', status: 'active', secrecy: 'public' })] as TurnContext['agreements'];
		ctx.threads = [row({ id: 'study_thread', description: 'PRIMARY_THREAD_MARKER', relatedEntityIds: ['loc_study'],
			status: 'open', significance: 'major' })] as TurnContext['threads'];
		for (const continuityTarget of [undefined, 8000]) {
			const query = `/pov ${actor.name}`;
			const prompt = buildTurnPrompt(ctx, packet(query), 'entry_current', { continuityTarget,
				playerAction: query, presentNpcIds: ['pc_aurion'], sceneEntityIds: ['loc_study', 'local_gear'] });
			const sent = [prompt.prompt, ...prompt.messages.map(message => message.content)].join('\n');
			expect(sent).toContain('New Pier');
			const scene = prompt.contextRecords.find(record => record.kind === 'requiredScene')!;
			expect(prompt.prompt.slice(scene.start, scene.end)).toContain('New Pier');
			expect(sent).toContain('Brass sounding weight');
			expect(sent).toContain('Pay the pier watch at dawn.');
			expect(sent).toContain('Count the empty berths.');
			for (const marker of ['PRIMARY_WINDOW_MARKER', 'PRIMARY_ACTION_MARKER', 'PRIMARY_SATCHEL_MARKER', 'PRIMARY_DEAL_MARKER',
				'PRIMARY_THREAD_MARKER', 'STALE_QUARRY_BEAT', 'Maera Belaerys private study', 'I ask Maera about Volantis.']) {
				expect(sent).not.toContain(marker);
			}
			expect(prompt.dialogueSourceIds).not.toContain('stale_pov');
		}
		ctx.recentEntries.at(-1)!.content = '[ Time 7:56 PM | Location: New Pier ] The watch lowers its lantern.';
		const resumed = buildTurnPrompt(ctx, packet(`/pov ${actor.name}`), 'entry_current');
		expect(resumed.dialogueSourceIds).toEqual(['stale_pov']);
		expect(resumed.messages[0].content).toContain('The watch lowers its lantern.');
	});

	it('keeps a lean Classic historical spine with owned developments and recent sourced outcomes', () => {
		const ctx = context();
		const movement = 'The harbor clerk learned who changed the seals.';
		const chapter = (number: number, sceneOutcome: string): TurnContext['chapters'][number] => row({ storyId: 'story_test', id: `chapter_${number}`, number,
			title: `Campaign chapter ${number}`, sceneOutcome, irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: [`source_${number}`], sourceEventIds: [], metadata: {} });
		ctx.chapters = [chapter(1, 'COVERED_SAGA_CHAPTER'), chapter(2, 'COVERED_ARC_CHAPTER'),
			chapter(3, 'OLD_LOOSE_ACCOUNT'), chapter(4, 'The port reopened at dawn.'), chapter(5, 'The last ferry reached port.')];
		ctx.arcs = [row({ storyId: 'story_test', sourceEventIds: [], id: 'arc_saga', number: 1, title: 'Covered arc', chapterIds: ['chapter_1'], summary: 'COVERED_SAGA_ARC',
			openThreadIds: [], metadata: {} }), row({ storyId: 'story_test', sourceEventIds: [], id: 'arc_seals', number: 2, title: 'Seals', chapterIds: ['chapter_2'],
			summary: `Arc overview:\nThe port changed hands.\n\n${'OLD_ARC_ACCOUNT '.repeat(500)}\n\nCharacter movement:\nHarbor Clerk: ${movement}`,
			openThreadIds: [], metadata: { characterArcs: [{ name: 'Harbor Clerk', development: movement, sourceChapterIds: ['chapter_2'] }] } })];
		ctx.sagas = [row({ storyId: 'story_test', overallTone: '', keyFactionShifts: [], majorPowerChanges: [], lingeringThreads: [],
			sourceEventIds: [], openThreadIds: [], id: 'saga_1', number: 1, title: 'Founding', arcIds: ['arc_saga'], metadata: { summarySource: 'llm' },
			summary: `Founding account\n${'OLD_SAGA_ACCOUNT '.repeat(500)}\n\nSaga consequence: The port won its charter.` })];
		const prompt = buildTurnPrompt(ctx, packet(), 'entry_current');
		const history = prompt.stableHistoryContext;
		for (const text of ['The port won its charter.', 'The port changed hands.', 'Campaign chapter 3',
			'The port reopened at dawn.', 'The last ferry reached port.', `Harbor Clerk: ${movement}`, 'source chapters: 2']) expect(history).toContain(text);
		for (const text of ['COVERED_SAGA_CHAPTER', 'COVERED_ARC_CHAPTER', 'COVERED_SAGA_ARC', 'OLD_LOOSE_ACCOUNT',
			'OLD_ARC_ACCOUNT', 'OLD_SAGA_ACCOUNT']) expect(history).not.toContain(text);
		expect(history.split(movement)).toHaveLength(2);
		expect(prompt.contextRecords).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'chapters', id: 'chapter_5' }),
			expect.objectContaining({ kind: 'arcs', id: 'arc_seals' }), expect.objectContaining({ kind: 'sagas', id: 'saga_1' })]));
	});

	it('serializes authored cues once for the addressed NPC without sharing private context', async () => {
		const ctx = context();
		const maera = ctx.entities.find(entity => entity.id === 'npc_maera')!;
		const personality = 'Never mistakes silence for consent.';
		const voice = '“Not without a witness.”';
		const authored = parseCharacterMarkdown(`## Personality\n### Under pressure\n- ${personality}\n## Speech Style\n> ${voice}`, {});
		if (!authored.ok) throw new Error(authored.error);
		maera.state = { present: true, ...authored.patch, knownFacts: ['MAERA_PRIVATE_LEDGER.'] };
		ctx.recentEntries[1].content += ' Addam Velaryon sits near the door.';
		ctx.gmBrief = { storyId: 'story_test', currentTurn: 2, currentWorldTime: null, dueEvents: [], recentEvents: [], scheduledEvents: [],
			npcEvents: [{ npcEntityId: 'npc_maera', eventIds: ['event_secret'], summary: 'GM_ONLY_LEDGER_PLOT.', visibility: 'secret' }] };
		const { text, packet: prepared } = await capture(ctx, { ...compact, presentNpcIds: ['npc_maera', 'npc_addam'] }, 'I ask Maera Belaerys about the ledger.');
		expect(text).toContain(`[Personality]: Under pressure: - ${personality}`);
		expect(text).toContain(`[Voice]: > ${voice}`);
		for (const cue of [personality, voice]) expect(text.split(cue)).toHaveLength(2);
		expect(text).toContain('[secret narrator-only] linked: GM_ONLY_LEDGER_PLOT.');
		const speaker = prepared.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
		expect(speaker).toContain('MAERA_PRIVATE_LEDGER.');
		expect(speaker).not.toContain('GM_ONLY_LEDGER_PLOT.');
		const witness = prepared.dialogueActorCards.find(card => card.id === 'npc_addam')!.text;
		for (const cue of [personality, voice, 'MAERA_PRIVATE_LEDGER.', 'GM_ONLY_LEDGER_PLOT.']) expect(witness).not.toContain(cue);
	});

	it('places one sourced faction intention in the dynamic tail without moving cached history or forecasts into canon', () => {
		const ctx = context();
		ctx.story.metadata = { factionWorkflow: { version: 1, attempts: [{ id: 'grateful_offer', status: 'intended', factionName: 'Belaerys household', actorEntityIds: ['npc_maera'], locationId: 'loc_study', intention: { action: 'Offer shelter to an old ally.', motive: 'PRIVATE_GRATITUDE', manner: 'Warm and wry.', basis: ['old_kindness'], limits: ['The ally may decline.'], opposition: 'Consent is unresolved.' } }], forecasts: [{ development: 'FORECAST_IS_NOT_CANON' }] } };
		const prepared = buildTurnPrompt(ctx, packet('I ask Maera about the offer.'), 'entry_current', { playerAction: 'I ask Maera about the offer.', presentNpcIds: ['npc_maera'] });
		expect(prepared.dynamicPrompt).toContain('PRIVATE_GRATITUDE');
		expect(prepared.stableContext).not.toContain('PRIVATE_GRATITUDE');
		expect(prepared.dynamicPrompt).not.toContain('FORECAST_IS_NOT_CANON');
		expect(prepared.factionCueSelection).toMatchObject({ sourceKey: 'intent:grateful_offer', cardId: 'grateful_offer', mode: 'direct' });
		expect(prepared.dynamicContextRecords.filter(row => row.kind === 'factionCue')).toHaveLength(1);
		const prefix = prepared.stableContext;
		(ctx.story.metadata.factionWorkflow as any).attempts[0].intention.motive = 'CHANGED_PRIVATE_MOTIVE';
		const changed = buildTurnPrompt(ctx, packet('I ask Maera about the offer.'), 'entry_current', { playerAction: 'I ask Maera about the offer.', presentNpcIds: ['npc_maera'] });
		expect(changed.stableContext).toBe(prefix);
	});
	it('does not borrow the primary scene’s faction cue for an unresolved parallel POV', () => {
		const ctx = context();
		ctx.story.metadata = { factionWorkflow: { attempts: [{
			id: 'study_offer', status: 'intended', factionName: 'Belaerys household',
			actorEntityIds: ['npc_maera'], locationId: 'loc_study',
			intention: { action: 'Offer shelter.', motive: 'PRIMARY_ONLY_MOTIVE', manner: 'Quietly.', basis: ['old_kindness'], limits: ['The ally may decline.'], opposition: 'Consent is unresolved.' },
		}] } };
		const options = { playerAction: 'Continue Addam’s scene.', presentNpcIds: ['npc_maera'] };
		expect(buildTurnPrompt(ctx, packet(), 'entry_current', options).factionCueSelection?.cardId).toBe('study_offer');
		ctx.scenePov = { character: 'Addam Velaryon', direction: null };
		ctx.sceneLocationId = null;
		const parallel = buildTurnPrompt(ctx, packet(), 'entry_current', options);
		expect(parallel.factionCueSelection).toBeUndefined();
		expect(parallel.dynamicPrompt).not.toContain('PRIMARY_ONLY_MOTIVE');
	});

	it('keeps a scene bystander available to dialogue without sending their full card to the narrator', () => {
		const ctx = context();
		ctx.recentEntries[1].content += ' Addam Velaryon sits near the door.';
		ctx.entities.find(entity => entity.id === 'npc_addam')!.state = { present: true, currentPlan: 'Interrupt Maera to demand the harbor ledger.' };
		ctx.beliefs = [row({ id: 'belief_addam', storyId: ctx.story.id, believerEntityId: 'npc_addam',
			subjectEntityId: null, belief: 'The harbor ledger is hidden in the study.', confidence: 0.9,
			visibility: 'secret', evidenceEventIds: [], sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [] })] as TurnContext['beliefs'];
		const prompt = buildTurnPrompt(ctx, packet('I ask Maera about Volantis.'), 'entry_current', {
			playerAction: 'I ask Maera about Volantis.', presentNpcIds: ['npc_maera', 'npc_addam'] });
		expect(prompt.prompt).toContain('Character npc_maera / Maera Belaerys');
		expect(prompt.prompt).not.toContain('Character npc_addam / Addam Velaryon');
		expect(prompt.prompt).not.toContain('Interrupt Maera to demand the harbor ledger.');
		expect(prompt.prompt).not.toContain('The harbor ledger is hidden in the study.');
		expect(prompt.dialogueActorCards.find(card => card.id === 'npc_addam')?.text)
			.toContain('Character npc_addam / Addam Velaryon');
	});
	it('tracks an OOC correction as retained narrator evidence', () => {
		const ctx = context();
		ctx.recentControlEntries = [row({ id: 'entry_correction', storyId: ctx.story.id, type: 'user_action',
			content: 'No, her eyes are green.', position: 3, parentId: null, branchId: null,
			metadata: { nonCanon: true } })] as TurnContext['recentEntries'];
		const prompt = buildTurnPrompt(ctx, packet('I ask Maera about her eyes.'), 'entry_current', {
			playerAction: 'I ask Maera about her eyes.' });
		const selection = buildContextSelection({ packet: prompt, ranges: [{ start: 0, end: prompt.prompt.length }],
			loaded: { playerCorrections: 1 }, includeDialogue: true });
		expect(prompt.prompt).toContain('No, her eyes are green.');
		expect(selection.groups[0]).toMatchObject({ sentIds: ['entry_correction'], partialIds: [] });
	});
	it('keeps remote open threads out of a quiet local scene ledger', () => {
		const ctx = context();
		ctx.threads = [row({ id: 'remote_dispute', storyId: ctx.story.id,
			description: 'A distant faction dispute demands a messenger.', status: 'open',
			significance: 'major', relatedEntityIds: ['remote_harbor'] })] as TurnContext['threads'];
		const prompt = buildTurnPrompt(ctx, packet('I have breakfast with Maera.'), 'entry_current', {
			playerAction: 'I have breakfast with Maera.', presentNpcIds: ['npc_maera'] });
		expect(prompt.prompt).not.toContain('A distant faction dispute demands a messenger.');
	});
	it('does not treat a bystander as an involved actor for a remote faction cue', () => {
		const ctx = context();
		const frame = strategicWorldFrameSchema.parse({ id: 'frame_scarf', storyId: ctx.story.id,
			plotCards: [{ id: 'remote_scarf', title: 'The Distant Scarf Dispute',
				logline: 'A guild quarrels over blue scarves elsewhere.', pressure: 90, visibility: 'public',
				actorEntityIds: ['npc_addam'], locationIds: ['loc_remote'], playerTouchpoints: ['blue scarf'],
				sourceRefs: [{ sourceType: 'event', sourceId: 'event_remote_scarf', label: 'Scarf dispute' }] }],
			activationPlan: { activateNow: ['remote_scarf'] } });
		ctx.story.currentTurn = 2;
		ctx.story.metadata = { plotBrain: { lastFrame: frame, lastFrameId: frame.id, lastFrameTurn: 2 } };
		const presentNpcIds = ['npc_maera', 'npc_addam'];
		const personal = buildTurnPrompt(ctx, packet('I examine Maera Belaerys’s blue scarf.'), 'entry_current', {
			playerAction: 'I examine Maera Belaerys’s blue scarf.', presentNpcIds });
		expect(personal.factionCueSelection).toBeUndefined();
		const involved = buildTurnPrompt(ctx, packet('I show Addam Velaryon the blue scarf.'), 'entry_current', {
			playerAction: 'I show Addam Velaryon the blue scarf.', presentNpcIds });
		expect(involved.factionCueSelection).toMatchObject({ cardId: 'remote_scarf', mode: 'ambient' });
	});
	it('holds a selected cue across a scene change until final-source feedback resolves it', () => {
		const ctx = context();
		const sourceKey = 'world_event:event_levy';
		const frame = strategicWorldFrameSchema.parse({ id: 'frame_levy', storyId: ctx.story.id,
			plotCards: [{ id: 'levy', title: 'The Harbor Levy', logline: 'Passage fees rise.',
				visibility: 'public', locationIds: ['loc_study'], playerTouchpoints: ['book passage'],
				sourceRefs: [{ sourceType: 'world_event', sourceId: 'event_levy', label: 'Local fee' }] }],
			activationPlan: { activateNow: ['levy'] } });
		ctx.story.currentTurn = 2;
		const presentation = { sceneKey: 'previous_scene', observedSceneKey: 'previous_scene',
			attemptedSourceKey: sourceKey, attemptEntryId: 'narration_1', attemptStatus: 'selected' };
		ctx.story.metadata = { plotBrain: { lastFrame: frame, lastFrameId: frame.id, lastFrameTurn: 2 }, factionPresentation: presentation };
		const prompt = () => buildTurnPrompt(ctx, packet('I book passage.'), 'entry_current', { playerAction: 'I book passage.' });
		expect(prompt().factionCueSelection).toBeUndefined();
		presentation.attemptStatus = 'uncertain';
		expect(prompt().factionCueSelection).toBeUndefined();
		presentation.attemptStatus = 'not_surfaced';
		expect(prompt().factionCueSelection).toMatchObject({ cardId: 'levy', sourceKey });
		presentation.attemptStatus = 'selected';
		expect(buildTurnPrompt(ctx, packet('I ask who ordered the levy.'), 'entry_current', {
			playerAction: 'I ask who ordered the levy.' }).factionCueSelection).toMatchObject({ cardId: 'levy', mode: 'direct' });
	});
	it('prioritizes a current-place plot thread over older unrelated threads', () => {
		const ctx = context();
		ctx.threads = [
			...Array.from({ length: 12 }, (_, index) => row({
				id: `remote_${index}`, storyId: 'story_test', description: `Remote dispute ${index}`,
				status: 'open', significance: 'moderate', relatedEntityIds: ['loc_remote'], relatedFactionIds: [],
				sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [], closedAt: null, closureReason: null,
			})),
			row({ id: 'local_plot', storyId: 'story_test', description: 'The harbor pilot contest begins here.',
				status: 'open', significance: 'moderate', relatedEntityIds: ['loc_study'], relatedFactionIds: [],
				sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [], closedAt: null, closureReason: null }),
		] as TurnContext['threads'];
		const prompt = buildTurnPrompt(ctx, packet('I ask about the local pilots.'), 'entry_current');
		expect(prompt.prompt).toContain('The harbor pilot contest begins here.');
		expect(prompt.prompt).not.toContain('Remote dispute 11');
	});
	it('keeps every available narrative entry after the latest chapter boundary until the dialogue allowance applies', () => {
		const ctx = context();
		ctx.recentEntries = Array.from({ length: 50 }, (_, index) => row({
			id: `entry_${index + 1}`, storyId: 'story_test', type: 'user_action', content: `Action ${index + 1}`,
			position: index + 1, parentId: null, branchId: null, metadata: {},
		})) as TurnContext['recentEntries'];
		ctx.chapters = [row({ id: 'chapter_1', storyId: 'story_test', number: 1, title: 'Boundary', sceneOutcome: '',
			irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: ['entry_10'],
			sourceEventIds: [], metadata: { endPosition: 10 } })] as TurnContext['chapters'];
		expect(unchapteredDialogueEntries(ctx).map(entry => entry.position)).toEqual(Array.from({ length: 40 }, (_, index) => index + 11));
		ctx.chapters[0].metadata = { endPosition: 40 };
		expect(unchapteredDialogueEntries(ctx).map(entry => entry.position)).toEqual(Array.from({ length: 10 }, (_, index) => index + 41));
	});
	it('retains two complete exchanges across a chapter boundary within the configured dialogue allowance', () => {
		const ctx = context();
		const exchange = (turn: number) => [
			row({ id: `entry_${turn}`, storyId: ctx.story.id, type: 'user_action', content: `Action ${turn}`,
				position: turn * 2 - 1, parentId: null, branchId: null, metadata: {} }),
			row({ id: `narration_${turn}`, storyId: ctx.story.id, type: 'narration', content: `Narration ${turn}`,
				position: turn * 2, parentId: `entry_${turn}`, branchId: null, metadata: {} }),
		];
		ctx.recentEntries = Array.from({ length: 12 }, (_, index) => exchange(index + 1)).flat() as TurnContext['recentEntries'];
		const options = { recentDialogueTurns: 20 };
		const firstPacket = buildTurnPrompt(ctx, packet(), 'entry_current', options);
		ctx.recentEntries.push(...(exchange(13) as TurnContext['recentEntries']));
		const nextPacket = buildTurnPrompt(ctx, packet(), 'entry_current', options);
		expect(firstPacket.messages).toHaveLength(24);
		expect(nextPacket.stableContext).toBe(firstPacket.stableContext);
		expect(nextPacket.messages.slice(0, firstPacket.messages.length)).toEqual(firstPacket.messages);
		ctx.chapters = [row({ id: 'chapter_1', storyId: ctx.story.id, number: 1, title: 'Boundary', sceneOutcome: 'The study changes.',
			irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: ['narration_12'],
			sourceEventIds: [], metadata: { endPosition: 24 } })] as TurnContext['chapters'];
		ctx.recentEntries = ctx.recentEntries.filter(entry => entry.position <= 24);
		expect(buildTurnPrompt(ctx, packet(), 'entry_current', options).messages.map(message => message.content))
			.toEqual(['Action 11', 'Narration 11', 'Action 12', 'Narration 12']);
		ctx.recentEntries.push(...(exchange(13) as TurnContext['recentEntries']));
		expect(buildTurnPrompt(ctx, packet(), 'entry_current', options).messages.map(message => message.content))
			.toEqual(['Action 11', 'Narration 11', 'Action 12', 'Narration 12', 'Action 13', 'Narration 13']);
		expect(buildTurnPrompt(ctx, packet(), 'entry_current', { recentDialogueTurns: 1 }).messages.map(message => message.content))
			.toEqual(['Action 13', 'Narration 13']);
	});
	it('keeps the production dialogue prefix append-only beyond 20 turns despite checkpoint and budget changes', () => {
		const ctx = context();
		const exchange = (turn: number) => [
			row({ id: `stable_action_${turn}`, storyId: ctx.story.id, type: 'user_action', content: ` Action ${turn}. `,
				position: turn * 2 - 1, parentId: null, branchId: null, metadata: {} }),
			row({ id: `stable_reply_${turn}`, storyId: ctx.story.id, type: 'narration', content: ` Narration ${turn}. `,
				position: turn * 2, parentId: `stable_action_${turn}`, branchId: null, metadata: {} }),
		] as TurnContext['recentEntries'];
		ctx.recentEntries = Array.from({ length: 21 }, (_, index) => exchange(index + 1)).flat();
		const options = { appendOnlyDialogue: true, recentDialogueTurns: 20, recentDialogueTokens: 512 };
		const first = buildTurnPrompt(ctx, packet('Look.'), 'entry_current', options);
		expect(first.messages).toHaveLength(42);
		expect(first.messages[0].content).toBe(' Action 1. ');
		ctx.recentEntries.push(...exchange(22));
		ctx.sceneCheckpoint = { version: 1, id: 'checkpoint_changed', storyId: ctx.story.id, locationId: null,
			scene: 'Changed scene', branchId: null, pov: 'primary', sourceStart: 1, sourceEnd: 44,
			sourceEntryIds: ['stable_reply_21'], sourceHash: 'a'.repeat(32), createdAt: now,
			notes: [{ sourceEntryId: 'stable_reply_21', position: 42, kind: 'statement', text: 'A refreshed scene note.' }] };
		const next = buildTurnPrompt(ctx, packet('Search elsewhere.'), 'entry_current', options);
		expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
		expect(next.messages.slice(first.messages.length)).toEqual([
			{ role: 'user', content: ' Action 22. ' }, { role: 'assistant', content: ' Narration 22. ' },
		]);
		expect(next.stableContext).toBe(first.stableContext);
	});

	it('restarts the append-only dialogue at a planned 20-turn window when its chapter is not written yet', () => {
		const ctx = context();
		const exchange = (turn: number) => [
			row({ id: `window_action_${turn}`, storyId: ctx.story.id, type: 'user_action', content: `Action ${turn}`,
				position: turn * 2 - 1, parentId: null, branchId: null, metadata: {} }),
			row({ id: `window_reply_${turn}`, storyId: ctx.story.id, type: 'narration', content: `Narration ${turn}`,
				position: turn * 2, parentId: `window_action_${turn}`, branchId: null, metadata: {} }),
		] as TurnContext['recentEntries'];
		ctx.recentEntries = Array.from({ length: 45 }, (_, index) => exchange(index + 1)).flat();
		ctx.chapters = [row({ id: 'chapter_1', storyId: ctx.story.id, number: 1, title: 'Boundary', sceneOutcome: 'The study changes.',
			irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: ['window_reply_20'],
			sourceEventIds: [], metadata: { endPosition: 40 } })] as TurnContext['chapters'];
		// Chapter 2 (turns 21-40) is still being summarized; the dialogue restarts after it anyway.
		ctx.plannedChapterEnd = 80;
		const options = { appendOnlyDialogue: true };
		const first = buildTurnPrompt(ctx, packet('Look.'), 'entry_current', options);
		expect(first.messages.map(message => message.content)).toEqual([
			'Action 39', 'Narration 39', 'Action 40', 'Narration 40',
			...[41, 42, 43, 44, 45].flatMap(turn => [`Action ${turn}`, `Narration ${turn}`]),
		]);
		expect(first.prompt).toContain('Turns after position 40 through position 80 are not in the canon timeline yet');
		// Every dialogue path restarts at the planned window, so the sliding one is told too.
		expect(buildTurnPrompt(ctx, packet('Look.'), 'entry_current').prompt).toContain('not in the canon timeline yet');
		ctx.recentEntries.push(...exchange(46));
		const next = buildTurnPrompt(ctx, packet('Look again.'), 'entry_current', options);
		expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
		// Once chapter 2 commits, the notice goes away and the dialogue is unchanged.
		ctx.chapters.push(row({ ...ctx.chapters[0], id: 'chapter_2', number: 2, sourceEntryIds: ['window_reply_40'], metadata: { endPosition: 80 } }) as TurnContext['chapters'][number]);
		const committed = buildTurnPrompt(ctx, packet('Look again.'), 'entry_current', options);
		expect(committed.messages).toEqual(next.messages);
		expect(committed.prompt).not.toContain('not in the canon timeline yet');
	});

	it('caps an abnormal append-only window instead of sending it whole', () => {
		const ctx = context();
		ctx.recentEntries = Array.from({ length: 3 }, (_, index) => [
			row({ id: `huge_action_${index}`, storyId: ctx.story.id, type: 'user_action', content: `Action ${index}`,
				position: index * 2 + 1, parentId: null, branchId: null, metadata: {} }),
			row({ id: `huge_reply_${index}`, storyId: ctx.story.id, type: 'narration', content: `Narration ${index} ${'word '.repeat(30_000)}`,
				position: index * 2 + 2, parentId: `huge_action_${index}`, branchId: null, metadata: {} }),
		]).flat() as TurnContext['recentEntries'];
		const built = buildTurnPrompt(ctx, packet('Look.'), 'entry_current', { appendOnlyDialogue: true });
		const tokens = built.messages.reduce((sum, message) => sum + countTokens(message.content), 0);
		expect(tokens).toBeLessThanOrEqual(MAX_RECENT_DIALOGUE_TOKENS);
		expect(built.messages.at(-1)?.content).toContain('Narration 2');
	});

	it('keeps an earlier player action paired with its reply after the chapter boundary', () => {
		const ctx = context();
		ctx.recentEntries = [
			row({ id: 'late_action', storyId: ctx.story.id, type: 'user_action', content: 'I ask Mira about the promise.', position: 5, parentId: null, branchId: null, metadata: {} }),
			row({ id: 'late_reply', storyId: ctx.story.id, type: 'narration', content: 'Mira confirms the promise was kept.', position: 21, parentId: 'late_action', branchId: null, metadata: {} }),
		] as TurnContext['recentEntries'];
		ctx.chapters = [row({ id: 'chapter_1', storyId: ctx.story.id, number: 1, title: 'Boundary', sceneOutcome: 'Earlier events.',
			irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: [],
			sourceEventIds: [], metadata: { endPosition: 20 } })] as TurnContext['chapters'];
		expect(buildTurnPrompt(ctx, packet(), 'entry_current', { recentDialogueTurns: 2 }).messages.map(message => message.content))
			.toEqual(['I ask Mira about the promise.', 'Mira confirms the promise was kept.']);
	});
	it('keeps a called NPC profile and their own remembered belief', () => {
		const ctx = context();
		const addam = ctx.entities.find(entity => entity.id === 'npc_addam')!;
		addam.state = { present: false, appearance: 'A scar across his brow.', personality: 'Dry and guarded.',
			bio: 'Once captained the harbor watch.', goals: ['Find the missing harbor ledger.'] };
		ctx.beliefs = [row({ id: 'belief_addam', believerEntityId: 'npc_addam', subjectEntityId: null,
			belief: 'The watch captain hid the ledger.', confidence: 0.8 })] as TurnContext['beliefs'];
		const prompt = buildTurnPrompt(ctx, packet('I call for Addam Velaryon.'), 'entry_current');
		expect(prompt.prompt).toContain('A scar across his brow.');
		expect(prompt.prompt).toContain('Dry and guarded.');
		expect(prompt.prompt).toContain('Once captained the harbor watch.');
		expect(prompt.prompt).toContain('Find the missing harbor ledger.');
		expect(prompt.prompt).toContain('Addam Velaryon: The watch captain hid the ledger.');
	});
	it('shortens recent dialogue only when a source-linked checkpoint carries older scene notes', () => {
		const ctx = context();
		ctx.recentEntries = Array.from({ length: 20 }, (_, index) => [
			row({ id: `entry_${index}`, storyId: 'story_test', type: 'user_action', content: `I speak ${index}.`,
				position: index * 2 + 1, parentId: null, branchId: null, metadata: {} }),
			row({ id: `narration_${index}`, storyId: 'story_test', type: 'narration',
				content: `Mara replies ${index}. ${'scene detail '.repeat(500)}`,
				position: index * 2 + 2, parentId: `entry_${index}`, branchId: null, metadata: {} }),
		]).flat() as TurnContext['recentEntries'];
		ctx.sceneCheckpoint = {
			version: 1, id: 'checkpoint_1', storyId: 'story_test', locationId: 'loc_study', scene: 'The study',
			branchId: null, pov: 'primary', sourceStart: 1, sourceEnd: 40,
			sourceEntryIds: ['narration_9'], sourceHash: 'a'.repeat(32),
			notes: [{ sourceEntryId: 'narration_9', position: 20, kind: 'statement', text: 'Mara promised to wait.' }],
			createdAt: now,
		};
		const withNote = buildTurnPrompt(ctx, packet(), 'entry_current', { recentDialogueTokens: 15_000 });
		expect(withNote.prompt).toContain('Mara promised to wait.');
		ctx.sceneCheckpoint.notes = [];
		const withoutNote = buildTurnPrompt(ctx, packet(), 'entry_current', { recentDialogueTokens: 15_000 });
		expect(withoutNote.messages.length).toBeGreaterThan(withNote.messages.length);
	});
	it('keeps a remote checkpoint thread out of a quiet scene but retains direct inquiry and commitments', () => {
		const ctx = context();
		ctx.recentEntries[0].position = 100;
		ctx.recentEntries[1].position = 101;
		ctx.threads = [row({ id: 'thread_saffron', storyId: 'story_test', description: 'The Saffron Coup remains unfinished in a distant capital.',
			status: 'open', significance: 'high', relatedFactionIds: [], relatedEntityIds: [],
			sourceEntryIds: ['narration_old'], sourceEventIds: [], sourcePatchIds: [], closedAt: null, closureReason: null })] as TurnContext['threads'];
		ctx.sceneCheckpoint = {
			version: 1, id: 'checkpoint_old', storyId: 'story_test', locationId: 'loc_study', scene: 'The study',
			branchId: null, pov: 'primary', sourceStart: 20, sourceEnd: 20,
			sourceEntryIds: ['narration_old'], sourceHash: 'a'.repeat(32),
			notes: [{ sourceEntryId: 'narration_old', position: 20, kind: 'statement', text: 'Maera promised to wait.' }],
			projection: { compilerVersion: 'scene-projection-v1', participants: [], completedBeats: [],
				unresolvedActions: [
					{ id: 'thread_saffron', kind: 'thread', summary: 'The Saffron Coup remains unfinished in a distant capital.', sourceEntryIds: ['narration_old'], sourceEventIds: [] },
					{ id: 'agreement_maera', kind: 'agreement', summary: 'Maera promised to wait until dusk.', sourceEntryIds: ['narration_old'], sourceEventIds: [] },
				], commitments: [], factIds: [], beliefIds: [] }, createdAt: now,
		};
		const quiet = buildTurnPrompt(ctx, packet('I drink tea with Maera.'), 'entry_current', { playerAction: 'I drink tea with Maera.' });
		expect(quiet.prompt).not.toContain('The Saffron Coup remains unfinished');
		expect(quiet.prompt).toContain('Maera promised to wait until dusk.');
		const asked = buildTurnPrompt(ctx, packet('I ask about the Saffron Coup.'), 'entry_current', { playerAction: 'I ask about the Saffron Coup.' });
		expect(asked.prompt).toContain('The Saffron Coup remains unfinished');
	});
	it('places sourced campaign facts ahead of history and retains complete bullets under budget', () => {
		const ctx = context();
		ctx.story.metadata = { campaignState: [{ key: 'yin_betrothal', kind: 'current', statement: 'The Yin betrothal was annulled.', evidence: 'The Yin betrothal was annulled.', sourceEntryId: 'entry_annulment', sourcePosition: 20 }] };
		const retrieved = { ...packet(), packet: 'Older history: the betrothal was sealed.' };
		const result = buildTurnPrompt(ctx, retrieved, 'entry_current');
		expect(result.prompt.indexOf('The Yin betrothal was annulled.')).toBeLessThan(result.prompt.indexOf('Older history'));
		expect(result.contextRecords).toContainEqual(expect.objectContaining({ kind: 'campaignState', id: 'yin_betrothal' }));
		expect(buildContextSelection({ packet: result, ranges: [{ start: 0, end: result.prompt.length }], loaded: { campaignState: 1 }, includeDialogue: true }).groups[0]).toMatchObject({ sent: 1, sentIds: ['yin_betrothal'], omitted: 0 });
		expect(applyPromptContextBudget(result.prompt, 2000, undefined, result.contextRecords).value).toContain('The Yin betrothal was annulled.');
	});
	it('keeps old open leads out of general news while retaining explicit lookup', () => {
		const ctx = context();
		ctx.recentEntries.at(-1)!.position = 300;
		ctx.story.metadata = { campaignState: [
			{ key: 'skiff', kind: 'open_thread', statement: 'An empty skiff remains at the customs pier.', evidence: 'An empty skiff remains at the customs pier.', sourceEntryId: 'narration_old', sourcePosition: 20 },
			{ key: 'ruler', kind: 'current', statement: 'Aurion rules Volantis as Archon.', evidence: 'Aurion rules Volantis as Archon.', sourceEntryId: 'narration_old', sourcePosition: 20 },
		] };
		const general = buildTurnPrompt(ctx, packet('What is happening around the city?'), 'entry_current');
		expect(general.prompt).toContain('Aurion rules Volantis as Archon.');
		expect(general.prompt).not.toContain('An empty skiff remains at the customs pier.');
		const specific = buildTurnPrompt(ctx, packet('What happened to the skiff?'), 'entry_current');
		expect(specific.prompt).toContain('An empty skiff remains at the customs pier.');
	});
	it('keeps a fact established since the last chapter out of the cached prefix until that chapter lands', () => {
		// On The Black Walls a new campaign fact changed the system prompt mid-chapter 14 times in 258 turns, and
		// gemini-4-argon read nothing from cache on each of those turns.
		const ctx = context();
		ctx.recentEntries.at(-1)!.position = 300;
		ctx.chapters = [row({ id: 'chapter_1', storyId: 'story_test', number: 1, title: 'Before', sceneOutcome: 'The harbor fell quiet.',
			irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: [], sourceEventIds: [], metadata: { endPosition: 280 } })] as TurnContext['chapters'];
		const fact = (key: string, statement: string, sourcePosition: number) => ({ key, kind: 'current', statement, evidence: statement, sourceEntryId: `narration_${sourcePosition}`, sourcePosition });
		const ruler = fact('ruler', 'Aurion rules Volantis as Archon.', 120);
		ctx.story.metadata = { campaignState: [ruler] };
		const before = buildTurnPrompt(ctx, packet('I walk the quay.'), 'entry_current');
		expect(before.stableContext).toContain('Aurion rules Volantis as Archon.');
		// A new fact from this chapter's turns: the prefix is unchanged, and the fact is in the turn's own context.
		ctx.story.metadata = { campaignState: [ruler, fact('seal', 'Aurion sealed the war-prize attestation.', 296)] };
		const after = buildTurnPrompt(ctx, packet('I walk the quay.'), 'entry_current');
		expect(after.stableContext).toBe(before.stableContext);
		expect(after.dynamicPrompt).toContain('Campaign state established since the last chapter');
		expect(after.dynamicPrompt).toContain('Aurion sealed the war-prize attestation.');
		expect(after.contextRecords.filter(record => record.kind === 'campaignState').map(record => record.id).sort()).toEqual(['ruler', 'seal']);
		// Once the chapter that covers it is committed, it joins the settled list in the prefix.
		ctx.chapters[0].metadata = { endPosition: 298 };
		const landed = buildTurnPrompt(ctx, packet('I walk the quay.'), 'entry_current');
		expect(landed.stableContext).toContain('Aurion sealed the war-prize attestation.');
		expect(landed.dynamicPrompt).not.toContain('Campaign state established since the last chapter');
	});
	it('delivers NPC intent beside belief limits and retains it within a bounded prompt', () => {
		const ctx = context();
		const agency = { currentGoal: 'Keep her younger brother out of royal service.', currentPlan: 'Secure an apprenticeship before the appointment is announced.', lastIndependentAction: 'Asked her merchant cousin to take him aboard.', nextOpportunity: 'The cousin returns tomorrow; she intends to meet him.', constraint: 'She will not openly accuse her husband.' };
		const maera = ctx.entities.find(entity => entity.id === 'npc_maera')!;
		maera.state = { ...maera.state, ...agency, nextOpportunityRecordedAt: 'Evening, September 10' };
		maera.metadata = { promptTemplate: '{{name}}: {{bio}}' };
		ctx.entities.find(entity => entity.id === 'pc_aurion')!.state = { relationship: 'self', currentPlan: 'PRIVATE_PLAYER_INTENT' };
		ctx.entities.find(entity => entity.id === 'npc_addam')!.state = { present: false, currentPlan: 'UNRELATED_OFFSTAGE_PLAN' };
		ctx.beliefs = [row({ id: 'belief_maera', storyId: ctx.story.id, believerEntityId: 'npc_maera', subjectEntityId: null, belief: 'The appointment is still unannounced.', confidence: 0.8, visibility: 'secret', evidenceEventIds: [], sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [] })];
		const result = buildTurnPrompt(ctx, packet('I ask Maera about her brother.'), 'entry_current');
		for (const value of Object.values(agency)) expect(result.prompt).toContain(value);
		expect(result.prompt).toContain('recorded at Evening, September 10');
		expect(result.prompt).toContain('The appointment is still unannounced.');
		expect(result.prompt).toContain('plans are not completed actions');
		expect(result.prompt).not.toContain('PRIVATE_PLAYER_INTENT');
		expect(result.prompt).not.toContain('UNRELATED_OFFSTAGE_PLAN');
		const final = applyPromptContextBudget(result.prompt, 1000, undefined, result.contextRecords.filter(record => record.kind === 'entities'));
		for (const value of Object.values(agency)) expect(final.value).toContain(value);
		expect(countTokens(final.value)).toBeLessThanOrEqual(1000);
		const small = applyPromptContextBudget(result.prompt, 160, undefined, result.contextRecords.filter(record => record.kind === 'entities'));
		expect(small.value).not.toContain(agency.currentGoal);
	});
	it('does not invent missing NPC plans or restore an explicitly cleared plan from metadata', () => {
		const ctx = context();
		const maera = ctx.entities.find(entity => entity.id === 'npc_maera')!;
		maera.state = { present: true, currentGoal: 'Protect her brother.', currentPlan: null };
		maera.metadata = { currentPlan: 'OBSOLETE_PLAN' };
		const result = buildTurnPrompt(ctx, packet('I ask Maera about her brother.'), 'entry_current');
		expect(result.prompt).toContain('Current plan: not established');
		expect(result.prompt).toContain('Last independent action: not established');
		expect(result.prompt).not.toContain('OBSOLETE_PLAN');
	});
	it('includes saved player capabilities and stops using explicitly cleared buffs', () => {
		const ctx = context();
		const player = ctx.entities.find(row => row.id === 'pc_aurion')!;
		player.state = { ...(player.state as Record<string, unknown>), playerCapabilities: { abilities: ['Keen senses — tracks faint sounds'], buffs: ['Cold ward — until dawn'] } };
		player.metadata = { originalMetadata: { playerCapabilities: { abilities: ['Obsolete power'], buffs: ['Expired blessing'] } } };
		const prompt = buildTurnPrompt(ctx, packet('I listen at the door.'), 'entry_current');
		expect(prompt.prompt).toContain('[Abilities]:\n- Keen senses — tracks faint sounds');
		expect(prompt.prompt).toContain('[Active buffs]:\n- Cold ward — until dawn');
		expect(prompt.prompt).not.toContain('Expired blessing');
		player.state = { ...(player.state as Record<string, unknown>), playerCapabilities: { abilities: [], buffs: [] } };
		const cleared = buildTurnPrompt(ctx, packet('I listen at the door.'), 'entry_current');
		expect(cleared.prompt).not.toContain('[Active buffs]:');
		expect(cleared.prompt).not.toContain('Obsolete power');
	});

	it('retains sourced structured knowledge after older covered chapters leave the bounded narrator prompt', () => {
		const ctx = context();
		ctx.chapters = Array.from({ length: 6 }, (_, index) => row({
			id: `chapter_${index + 1}`, storyId: 'story_test', number: index + 1, title: 'A quiet crossing',
			sceneOutcome: 'The party crossed the river.', irreversibleChanges: [], promisesDebtsOaths: [], openThreads: [],
			discoveredClues: [], factionChanges: [], metadata: {}, sourceEntryIds: [`entry_${index + 1}`], sourceEventIds: [],
			npcKnowledgeChanges: index === 0 ? [{ npc: 'Maera Belaerys', learned: 'The silver chapel key must stay hidden from the harbor watch.' }] : [],
			relationshipChanges: index === 0 ? ['Maera trusts Aurion because he rescued her daughter at the bridge.'] : [],
		}));
		const fields = buildArcMemoryFields(ctx.chapters);
		ctx.arcs = [row({ id: 'arc_1', storyId: 'story_test', number: 1, title: 'The river journey', chapterIds: ctx.chapters.map((chapter) => chapter.id),
			// A long overview must preserve the sourced character history after it.
			summary: `${'A long atmospheric overview of the river journey. '.repeat(90)}\n\nCharacter movement:\n- Maera Belaerys: The silver chapel key must stay hidden from the harbor watch.\n- Relationships: Maera trusts Aurion because he rescued her daughter at the bridge.`,
			openThreadIds: [], sourceEventIds: [], metadata: { characterArcs: fields.characterArcs },
		})];
		const prompt = buildTurnPrompt(ctx, packet('I ask Maera about the silver chapel key and the bridge rescue.'), 'entry_current');
		expect(prompt.prompt).not.toContain('- Chapter 1:');
		expect(prompt.prompt).toContain('The silver chapel key must stay hidden from the harbor watch.');
		expect(prompt.prompt).toContain('Maera trusts Aurion because he rescued her daughter at the bridge.');
		expect(prompt.prompt).toContain('[source chapters: 1]');
		expect(ctx.arcs[0].metadata.characterArcs).toEqual(fields.characterArcs);
		const records = prompt.contextRecords.filter(record => record.kind === 'arcs' || record.kind === 'chapters');
		const arcRecord = records.find(record => record.kind === 'arcs')!;
		const fullArc = prompt.prompt.slice(arcRecord.start, arcRecord.end);
		const final = applyPromptContextBudget(prompt.prompt, 1000, undefined, records);
		expect(countTokens(final.value)).toBeLessThanOrEqual(1000);
		// A budget too small for the record omits it with an explicit warning;
		// it cannot send an opening fragment that loses the later knowledge.
		expect(final.value.includes('- Arc 1:')).toBe(final.value.includes(fullArc));
		if (!final.value.includes(fullArc)) expect(final.value).toContain('Whole records crossing this boundary were omitted');
		const sufficient = applyPromptContextBudget(prompt.prompt, countTokens(prompt.prompt), undefined, records);
		expect(sufficient.value).toContain(fullArc);
	});
	it('keeps established local due effects when optional context is clipped', () => {
		const ctx = context();
		ctx.arcs = [row({ id: 'arc_crowded', storyId: 'story_test', number: 1, title: 'Long crossing',
			chapterIds: [], summary: 'A detailed older crossing continues. '.repeat(200),
			openThreadIds: [], sourceEventIds: [], metadata: {} })] as TurnContext['arcs'];
		ctx.gmBrief = { storyId: 'story_test', currentTurn: 8, currentWorldTime: null,
			dueEvents: ['The study door jams', 'Maera drops the lamp'].map((title, index) => ({
				id: `local_due_${index}`, type: 'scheme', status: 'due', title, body: `${title} during this exchange.`,
				turnsUntilDue: 0, worldTime: null, npcEntityIds: [], factionIds: [], locationIds: ['loc_study'],
				visibility: 'player_known',
			})), recentEvents: [{
				id: 'study_preparation', type: 'scene_transition', status: 'committed', title: 'The study was prepared for the meeting',
				body: 'The steward set fresh oil by the map table, brought in two extra chairs and closed the shutters to keep the wind out.',
				turnsUntilDue: null, worldTime: null, npcEntityIds: [], factionIds: [], locationIds: ['loc_study'], visibility: 'player_known',
			}], scheduledEvents: [], npcEvents: [] };
		const prompt = buildTurnPrompt(ctx, packet('I speak with Maera.'), 'entry_current', { playerAction: 'I speak with Maera.' });
		expect(countTokens(prompt.prompt)).toBeGreaterThan(600);
		expect(prompt.requiredDueEventIds).toEqual(['local_due_0', 'local_due_1']);
		const whole = prompt.contextRecords.filter(record => ['campaignState', 'locationLore', 'locationPlaces', 'entities', 'chapters', 'arcs', 'timelineEvents', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind));
		const required = prompt.contextRecords.filter(record => ['playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)
			|| prompt.requiredDueEventIds.includes(record.id));
		const final = applyPromptContextBudget(prompt.prompt, 400, undefined, whole, required);
		expect(final.truncated).toBe(true);
		expect(countTokens(final.value)).toBeLessThanOrEqual(400);
		expect(final.value).toContain('The study door jams');
		expect(final.value).toContain('Maera drops the lamp');
	});
	it('uses arc accounts for covered chapters and chapter accounts only for loose chapters', () => {
		const ctx = context();
		ctx.chapters = [
			row({ id: 'chapter_1', storyId: 'story_test', number: 1, title: 'Covered', sceneOutcome: 'Covered chapter duplicate.',
				irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
				relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: [], sourceEventIds: [], metadata: {} }),
			row({ id: 'chapter_2', storyId: 'story_test', number: 2, title: 'Loose', sceneOutcome: 'The new harbor toll is in force.',
				irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
				relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: [], sourceEventIds: [], metadata: {} }),
		] as TurnContext['chapters'];
		ctx.arcs = [row({ id: 'arc_1', storyId: 'story_test', number: 1, title: 'Harbor', chapterIds: ['chapter_1'],
			summary: 'The old toll was abolished.', openThreadIds: [], sourceEventIds: [], metadata: {} })] as TurnContext['arcs'];
		const prompt = buildTurnPrompt(ctx, packet(), 'entry_current');
		expect(prompt.prompt).toContain('The old toll was abolished.');
		expect(prompt.prompt).toContain('The new harbor toll is in force.');
		expect(prompt.prompt).not.toContain('Covered chapter duplicate.');
		expect(prompt.contextRecords.filter(record => record.kind === 'chapters').map(record => record.id)).toEqual(['chapter_2']);
	});
	it('lists an arc\'s open threads after the timeline entries, so a thread closing leaves the entries as they were', () => {
		// A prompt cache reads history only up to its first changed character. On The Black Walls an arc's thread line,
		// near the start of the timeline, changed at six of fourteen chapter boundaries and cost the whole history.
		const ctx = context();
		const chapter = (number: number, outcome: string) => row({ id: `chapter_${number}`, storyId: 'story_test', number, title: `Chapter ${number}`, sceneOutcome: outcome,
			irreversibleChanges: [], npcKnowledgeChanges: [], promisesDebtsOaths: [], discoveredClues: [],
			relationshipChanges: [], factionChanges: [], openThreads: [], sourceEntryIds: [], sourceEventIds: [], metadata: {} });
		ctx.chapters = [chapter(1, 'Covered by the arc.'), chapter(2, 'The new harbor toll is in force.')] as TurnContext['chapters'];
		ctx.arcs = [row({ id: 'arc_1', storyId: 'story_test', number: 1, title: 'Harbor', chapterIds: ['chapter_1'],
			summary: 'The old toll was abolished.', openThreadIds: ['thread_ledger', 'thread_fleet'], sourceEventIds: [], metadata: {} })] as TurnContext['arcs'];
		const thread = (id: string, description: string) => row({ id, storyId: 'story_test', description, status: 'open', significance: 'major',
			relatedFactionIds: [], relatedEntityIds: [], sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [], closedAt: null, closureReason: null });
		ctx.threads = [thread('thread_ledger', 'The missing ledger: who took it from the counting house'), thread('thread_fleet', 'The fleet at Moraq')] as TurnContext['threads'];
		const before = renderCanonTimeline(ctx);
		const arcEntry = before.slice(before.indexOf('- Arc 1'), before.indexOf('- Chapter 2'));
		expect(arcEntry).toContain('The old toll was abolished.');
		expect(arcEntry).not.toContain('missing ledger');
		const lastEntryEnd = before.indexOf('The new harbor toll is in force.') + 'The new harbor toll is in force.'.length;
		expect(before.slice(lastEntryEnd)).toMatch(/Threads from these arcs that are still open:\n- Arc 1: The missing ledger; The fleet at Moraq\n\nThe timeline ends with chapter 2/);
		// One thread closes: everything through the last entry is unchanged.
		ctx.threads = ctx.threads.slice(1);
		const after = renderCanonTimeline(ctx);
		expect(after.slice(0, lastEntryEnd)).toBe(before.slice(0, lastEntryEnd));
		expect(after.slice(lastEntryEnd)).toContain('- Arc 1: The fleet at Moraq');
		expect(after).not.toContain('missing ledger');
	});

	it('keeps the oversized full timeline available without sending it or its covered chapters to the GM', () => {
		const ctx = context();
		ctx.chapters = Array.from({ length: 10 }, (_, index) => row({
			id: `chapter_${index + 1}`, storyId: 'story_test', number: index + 1, title: `Chapter ${index + 1}`,
			sceneOutcome: `Chapter ${index + 1} account. ${'scene detail '.repeat(4_000)}`,
			irreversibleChanges: [], promisesDebtsOaths: [], openThreads: [], discoveredClues: [], factionChanges: [],
			npcKnowledgeChanges: [], relationshipChanges: [], metadata: {}, sourceEntryIds: [], sourceEventIds: [],
		}));
		ctx.arcs = [row({
			id: 'arc_1', storyId: 'story_test', number: 1, title: 'The full campaign', chapterIds: ctx.chapters.map(chapter => chapter.id),
			summary: `Arc account.\n\n${'historical detail '.repeat(6_000)}`, openThreadIds: [], sourceEventIds: [], metadata: {},
		})];
		const prompt = buildTurnPrompt(ctx, packet('What does Maera know?'), 'entry_current');
		// The full helper still renders the complete record; the live packet uses the arc spine.
		expect(prompt.contextRecords.filter(record => record.kind === 'chapters')).toEqual([]);
		expect(renderCanonTimeline(ctx)).toContain(ctx.arcs[0].summary.trim());
		expect(prompt.stableHistoryContext).toContain('Arc account.');
		expect(prompt.stableHistoryContext).not.toContain('historical detail');
		expect(prompt.dynamicPrompt).not.toContain('historical detail');
		expect(countTokens(prompt.dynamicPrompt)).toBeLessThan(16_500);
	});

	it('preserves what an NPC learned after a long conversation recap without sharing it with another actor', () => {
		const ctx = context();
		const learned = 'The silver key opens the chapel crypt only after sunset; Aurion entrusted it to Maera because the harbor watch cannot be trusted.';
		ctx.beliefs = [
			row({ id: 'belief_maera', believerEntityId: 'npc_maera', subjectEntityId: null, belief: `${'A long discussion of court manners. '.repeat(20)}\nPlayer revealed: ${'Earlier details about the dinner. '.repeat(20)}\nNPC learned: ${learned}\nEmotional shift: cautious trust`, confidence: 0.9 }),
			row({ id: 'belief_absent', believerEntityId: 'npc_addam', subjectEntityId: null, belief: 'An absent actor knows the secret tunnel.', confidence: 1 }),
		] as unknown as TurnContext['beliefs'];

		const prompt = buildTurnPrompt(ctx, packet('I follow Maera into the corridor.'), 'entry_current');
		expect(prompt.prompt).toContain(`Maera Belaerys: NPC learned: ${learned}`);
		expect(prompt.prompt).not.toContain('An absent actor knows the secret tunnel.');
		expect(prompt.prompt).not.toContain('A long discussion of court manners.');
	});

	it('keeps the relevant earned relationship reason with its source inside the existing character budget', () => {
		const ctx = context();
		ctx.entities.find((entity) => entity.id === 'npc_maera')!.state = {
			present: true,
			appearance: 'Elaborate embroidered robes. '.repeat(40),
			personality: 'Patient but unwilling to concede authority. '.repeat(40),
			knownFacts: ['The chapel crypt is sealed.'],
			relationship: { status: 'trusted ally', level: 62, history: [
				{ description: '[+12] Aurion rescued her daughter at the bridge, earning her trust despite their earlier quarrel.', entryId: 'entry_rescue', timestamp: 1 },
				{ description: '[+1] They shared a quiet supper.', entryId: 'entry_supper', timestamp: 2 },
			] },
		};
		const prompt = buildTurnPrompt(ctx, packet('I ask why she trusted me after the rescue at the bridge.'), 'entry_current');
		const block = prompt.prompt.split('Character npc_maera / Maera Belaerys')[1].split('\n\n')[0];
		expect(block).toContain('Aurion rescued her daughter at the bridge, earning her trust despite their earlier quarrel.');
		expect(block).toContain('[entry:entry_rescue]');
		expect(block).not.toContain('quiet supper');
		expect(block.length + 'Character npc_maera / Maera Belaerys'.length).toBeLessThanOrEqual(1800);
	});

	it('prioritizes an old scene participant oath beyond the former agreement caps and leaves fulfilled oaths closed', () => {
		const ctx = context();
		ctx.agreements = [
			...Array.from({ length: 90 }, (_, index) => row({ id: `agreement_${index}`, parties: ['pc_aurion', `npc_other_${index}`], category: 'debt', status: 'active', terms: `Unrelated cargo obligation ${index}.`, updatedAt: '2026-08-01T00:00:00.000Z' })),
			row({ id: 'agreement_maera', parties: ['pc_aurion', 'npc_maera'], category: 'oath', status: 'active', terms: 'Maera will shelter Aurion until the magistrate is brought to trial.', updatedAt: now }),
			row({ id: 'agreement_fulfilled', parties: ['npc_maera'], category: 'oath', status: 'fulfilled', terms: 'Already fulfilled: return the silver bell.' }),
		] as unknown as TurnContext['agreements'];
		const prompt = buildTurnPrompt(ctx, packet('I follow her into the corridor.'), 'entry_current');
		expect(prompt.prompt).toContain('Maera will shelter Aurion until the magistrate is brought to trial.');
		expect(prompt.prompt).not.toContain('Already fulfilled: return the silver bell.');
		expect(prompt.prompt.match(/^- active (?:debt|oath):/gm)).toHaveLength(8);
	});

	it('reserves remembered continuity when current state and portrayal fill a character card', () => {
		const ctx = context();
		const maera = ctx.entities.find((entity) => entity.id === 'npc_maera')!;
		maera.state = {
			present: true,
			appearance: 'Silver hair and embroidered robes. '.repeat(20),
			personality: 'Patient, observant, and fiercely independent. '.repeat(20),
			rank: 'Keeper of the imperial archives. '.repeat(10),
			currentAction: 'Inspecting the tiled floor beside the map table. '.repeat(10),
			emotionalState: 'Wary of the arriving messengers. '.repeat(10),
			currentDisposition: 'Protective but unwilling to concede authority. '.repeat(10),
			goals: Array.from({ length: 6 }, (_, index) => `Goal ${index}: ${'Find the hidden collection. '.repeat(10)}`),
			knownFacts: ['The silver key opens the chapel crypt.'],
			eventMemory: {
				did: ['Promised to keep Aurion hidden.'],
				saw: ['Saw the magistrate burn the ledger.'],
				knew: ['Aurion once trusted the magistrate.'],
				knows: ['The magistrate betrayed that trust.'],
			},
		};

		const prompt = buildTurnPrompt(ctx, packet('I follow her into the corridor.'), 'entry_current');
		const block = prompt.prompt.split('Character npc_maera / Maera Belaerys')[1].split('\n\n')[0];

		expect(block).toContain('known fact: The silver key opens the chapel crypt.');
		expect(block).toContain('did: Promised to keep Aurion hidden.');
		expect(block).toContain('saw: Saw the magistrate burn the ledger.');
		expect(block).toContain('knew: Aurion once trusted the magistrate.');
		expect(block).toContain('knows: The magistrate betrayed that trust.');
		expect(block.length + 'Character npc_maera / Maera Belaerys'.length).toBeLessThanOrEqual(1800);
	});

	it('keeps a complete relevant memory among many facts instead of clipping every fact into a fragment', () => {
		const ctx = context();
		const completeFact = 'Maera knows the silver chapel key came from Aurion: he entrusted it to her after the magistrate burned the ledger, on condition that she never surrender it to the harbor watch.';
		ctx.entities.find((entity) => entity.id === 'npc_maera')!.state = {
			present: true,
			appearance: 'Silver hair and embroidered robes. '.repeat(20),
			personality: 'Patient, observant, and fiercely independent. '.repeat(20),
			knownFacts: [completeFact, ...Array.from({ length: 5 }, (_, index) => `Unrelated recent fact ${index}.`)],
			eventMemory: {
				did: ['Old action.', 'Promised to conceal Aurion from the harbor watch until his innocence could be proved; she gave her word because he protected her daughter at the bridge.'],
				saw: ['Old sight.', 'Saw the magistrate burn the ledger.'],
				knew: ['Old knowledge.', 'Aurion once trusted the magistrate.'],
				knows: ['Old belief.', 'The magistrate betrayed that trust.'],
			},
		};

		const prompt = buildTurnPrompt(ctx, packet('I ask her about the silver chapel key.'), 'entry_current');
		const block = prompt.prompt.split('Character npc_maera / Maera Belaerys')[1].split('\n\n')[0];

		expect(block).toContain(completeFact);
		expect(block).toContain('Promised to conceal Aurion from the harbor watch until his innocence could be proved; she gave her word because he protected her daughter at the bridge.');
		expect(block).not.toContain('Unrelated recent fact');
		expect(block).not.toContain('Old action.');
		expect(block.match(/^- /gm)).toHaveLength(5);
		expect(block.length + 'Character npc_maera / Maera Belaerys'.length).toBeLessThanOrEqual(1800);
	});

	it('keeps beliefs for a scene-grounded actor despite a stale absent flag', () => {
		const ctx = context();
		ctx.entities.find((entity) => entity.id === 'npc_maera')!.state = { present: false };
		ctx.entities.push(entity('npc_scout', 'character', 'Nessa Vale', 'The party scout remains outside.', {
			present: false, partyMember: true,
		}));
		ctx.beliefs = [
			row({ id: 'belief_maera', believerEntityId: 'npc_maera', subjectEntityId: 'pc_aurion', belief: 'Aurion entrusted her with the silver key.', confidence: 1 }),
			row({ id: 'belief_scout', believerEntityId: 'npc_scout', subjectEntityId: null, belief: 'The distant scout knows the watch password.', confidence: 1 }),
		] as unknown as TurnContext['beliefs'];

		const prompt = buildTurnPrompt(ctx, packet('I answer her.'), 'entry_current');

		expect(prompt.prompt).toContain('Actor belief limits:');
		expect(prompt.prompt).toContain('Aurion entrusted her with the silver key.');
		expect(prompt.prompt).not.toContain('The distant scout knows the watch password.');
	});

	it('keeps a returning actor and their learned belief in compact mode despite a stale absent flag', () => {
		const ctx = context();
		ctx.entities.find((entity) => entity.id === 'npc_maera')!.state = { present: false };
		ctx.recentEntries[1].content = '[ Maera Belaerys\'s Study ]\nMaera Belaerys returns to the study and stands beside Aurion.';
		ctx.beliefs = [row({ id: 'belief_return', believerEntityId: 'npc_maera', subjectEntityId: null,
			belief: `${'Conversation recap: they discussed the harbor. '.repeat(20)}\nNPC learned: The delivery password is silver cranes cross at dawn.`,
			confidence: 1 }) as unknown as TurnContext['beliefs'][number]];

		const prompt = buildTurnPrompt(ctx, packet('I ask Maera to recall the delivery password.'), 'entry_current', compact);

		expect(prompt.prompt).toContain('Maera Belaerys: NPC learned: The delivery password is silver cranes cross at dawn.');
		expect(prompt.prompt).toContain('[Key History]: present in the current scene');
		expect(prompt.prompt).not.toContain('not currently visible');
		expect(prompt.contextRecords.some((record) => record.kind === 'beliefs' && record.id === 'belief_return')).toBe(true);
	});

	it.each([
		'“Listen. Maera Belaerys stands beside Aurion. That is the rumor.”',
		'If Maera Belaerys stands beside Aurion, the guards will be relieved.',
		'Maera Belaerys turns down the invitation by letter.',
		'Maera Belaerys stands beside Aurion. Maera Belaerys leaves the room.',
	])('does not restore an absent actor from indirect or outdated evidence: %s', (text) => {
		const ctx = context();
		ctx.entities.find(entity => entity.id === 'npc_maera')!.state = { present: false };
		ctx.recentEntries[1].content = `[ Study ]\n${text}`;
		ctx.beliefs = [row({ id: 'belief_absent', believerEntityId: 'npc_maera', subjectEntityId: null,
			belief: 'NPC learned: The key is in the garden.', confidence: 1 }) as unknown as TurnContext['beliefs'][number]];
		const prompt = buildTurnPrompt(ctx, packet('I ask Maera about the key.'), 'entry_current', compact);
		expect(prompt.contextRecords.some(record => record.id === 'belief_absent')).toBe(false);
		expect(prompt.prompt).not.toContain('The key is in the garden.');
	});

	it('keeps OOC exchanges out of narrator history and labels private thoughts', () => {
		const ctx = context();
		ctx.recentEntries.push(
			row({ id: 'entry_ooc_legacy', storyId: 'story_test', type: 'user_action', content: 'OOC: stop making the port mystical.', position: 3, parentId: null, branchId: null, metadata: {} }),
			row({ id: 'narration_ooc_legacy', storyId: 'story_test', type: 'narration', content: 'You are right. I will rewrite the port.', position: 4, parentId: 'entry_ooc_legacy', branchId: null, metadata: {} }),
			row({ id: 'entry_gm_control', storyId: 'story_test', type: 'user_action', content: '> Game Master: reset to the emperor\'s offer.', position: 5, parentId: null, branchId: null, metadata: {} }),
			row({ id: 'entry_ooc_tagged', storyId: 'story_test', type: 'user_action', content: 'Keep the correction concise.', position: 5, parentId: null, branchId: null, metadata: { actionType: 'ooc', nonCanon: true } }),
			row({ id: 'narration_ooc_tagged', storyId: 'story_test', type: 'narration', content: 'Tagged control response.', position: 6, parentId: 'entry_ooc_tagged', branchId: null, metadata: { actionType: 'ooc', nonCanon: true } }),
			row({ id: 'entry_gm_mention', storyId: 'story_test', type: 'user_action', content: 'I tell the GM of the merchant guild that the levy is late.', position: 6, parentId: null, branchId: null, metadata: {} }),
			row({ id: 'narration_gm_mention', storyId: 'story_test', type: 'narration', content: 'The guild master closes his ledger.', position: 6, parentId: 'entry_gm_mention', branchId: null, metadata: {} }),
			row({ id: 'narration_gm_control', storyId: 'story_test', type: 'narration', content: 'Control response that must not survive.', position: 6, parentId: 'entry_gm_control', branchId: null, metadata: {} }),
			row({ id: 'entry_pov_control', storyId: 'story_test', type: 'user_action', content: '/pov Maera | studies the harbor ledger.', position: 6, parentId: null, branchId: null, metadata: { actionType: 'pov' } }),
			row({ id: 'narration_pov_control', storyId: 'story_test', type: 'narration', content: 'Maera studies the harbor ledger alone.', position: 6, parentId: 'entry_pov_control', branchId: null, metadata: { actionType: 'pov' } }),
			row({ id: 'entry_think', storyId: 'story_test', type: 'user_action', content: '> I think to myself: "Maera is hiding something."', position: 7, parentId: null, branchId: null, metadata: { actionType: 'think' } }),
			row({ id: 'narration_think', storyId: 'story_test', type: 'narration', content: '[ Maera\'s Study ] Maera folds the map without looking up.', position: 8, parentId: 'entry_think', branchId: null, metadata: { actionType: 'think' } }),
		);

		const prompt = buildTurnPrompt(ctx, packet('I wait.'), 'entry_current');
		const history = prompt.messages.map((message) => message.content).join('\n');

		expect(history).not.toContain('stop making the port mystical');
		expect(history).not.toContain('I will rewrite the port');
		expect(history).not.toContain('Tagged control response');
		expect(history).not.toContain('reset to the emperor\'s offer');
		expect(history).not.toContain('Control response that must not survive');
		expect(history).not.toContain('/pov Maera');
		expect(history).toContain('Maera studies the harbor ledger alone');
		expect(history).toContain('I tell the GM of the merchant guild');
		expect(history).toContain('The guild master closes his ledger');
		expect(history).toContain('[PRIVATE THOUGHT — narrator only; not spoken or observable to NPCs]');
		expect(history).toContain('Maera is hiding something');
		expect(history).toContain("Maera folds the map without looking up");
		expect(prompt.prompt).not.toContain("Maera folds the map without looking up");
		expect(prompt.prompt).not.toContain('Tagged control response');
	});

	it('guards against over-broad client sceneEntityIds from loading unrelated active NPCs', () => {
		const ctx = context();
		const allEntityIds = ctx.entities.map((item) => item.id);
		const prompt = buildTurnPrompt(ctx, packet('I ask Maera what comes next'), 'entry_1', {
			sceneEntityIds: allEntityIds,
			presentNpcIds: allEntityIds.filter((id) => id.startsWith('npc_')),
		});

		expect(prompt.prompt).toContain('Maera Belaerys');
		expect(prompt.prompt).toContain('Player character:');
		expect(prompt.prompt).not.toContain('Addam Velaryon');
		expect(prompt.prompt).not.toContain('Aegon 0 Targaryen');
	});

	it('keeps stored context subordinate to the current scene and drops generated placeholder noise', () => {
		const ctx = context();
		ctx.entities.push(entity(
			'npc_first_self_stub',
			'character',
			'First Self',
			'First Self is important in this chapter checkpoint.',
			{ present: true, eventMemory: { did: ['Turn resolved'] } },
			{ createdFrom: 'character_reference_review' },
		));
		ctx.events = [
			row({ id: 'event_generic', storyId: 'story_test', type: 'scene', title: 'Turn resolved', body: 'Turn resolved.', status: 'resolved', metadata: {} }),
			row({ id: 'event_signal', storyId: 'story_test', type: 'political', title: 'The harbor pact fractures', body: 'Maera receives proof that the pact was altered.', status: 'committed', metadata: {} }),
		] as TurnContext['events'];

		const prompt = buildTurnPrompt(ctx, packet('I ask Maera about the altered pact'), 'entry_1', {
			sceneEntityIds: ['pc_aurion', 'npc_maera', 'npc_first_self_stub'],
			presentNpcIds: ['npc_maera', 'npc_first_self_stub'],
		});

		expect(prompt.system.startsWith('ROLEPLAY AUTHORITY:')).toBe(true);
		expect(prompt.system).toContain('SOURCE PRIORITY: Player input supplies only player-character intent');
		expect(prompt.prompt).toContain('<context_data>');
		expect(prompt.prompt).toContain('</context_data>');
		expect(prompt.prompt).not.toContain('First Self is important in this chapter checkpoint');
		expect(prompt.prompt).toContain('The harbor pact fractures');
		expect(prompt.prompt).not.toContain('Turn resolved.');
	});

	it('uses the story currentLocationId before stale entity current flags', () => {
		const ctx = context();
		ctx.recentEntries = ctx.recentEntries.filter((entry) => entry.type !== 'narration');
		ctx.entities[0] = entity('loc_study', 'location', 'Maera Belaerys private study', 'The authoritative room.', { current: false });
		ctx.entities.unshift(entity('loc_stale', 'location', 'Old Harbor', 'A stale location.', { current: true }));

		const prompt = buildTurnPrompt(ctx, packet(), 'entry_1');

		expect(prompt.prompt).toContain('Current location:\nMaera Belaerys private study');
		expect(prompt.prompt).not.toContain('Current location:\nOld Harbor');
	});

	it('gives a named current-scene actor a rich block before stale client scene ids', () => {
		const ctx = context();
		const stale = Array.from({ length: 6 }, (_, index) =>
			entity(`npc_stale_${index}`, 'character', `Stale Courtier ${index}`, `Stale courtier ${index}.`, { present: true, currentLocation: 'Occult Research Club Room' }),
		);
		ctx.entities.splice(2, 0, ...stale);
		ctx.entities.push(entity('npc_amaterasu', 'character', 'Amaterasu', 'The sun goddess refuses to be treated as an accessory.', {
			present: false,
			personality: 'patient but sovereign',
			speechStyle: 'measured and final',
		}));
		ctx.recentEntries[1] = row({
			id: 'narration_1', storyId: 'story_test', type: 'narration',
			content: '[ Inner Residence ] Amaterasu turns toward Aurion and waits for his answer.',
			position: 2, parentId: 'entry_1', branchId: null, metadata: {},
		});

		const prompt = buildTurnPrompt(ctx, packet('I answer her.'), 'entry_1', {
			sceneEntityIds: ['pc_aurion', ...stale.map((character) => character.id)],
			presentNpcIds: stale.map((character) => character.id),
		});

		expect(prompt.prompt).toContain('Character npc_amaterasu / Amaterasu');
		expect(prompt.prompt).toContain('The sun goddess refuses to be treated as an accessory.');
		expect(prompt.prompt).not.toContain('Character npc_stale_0 / Stale Courtier 0');
		expect(prompt.prompt.match(/^Character npc_/gm)).toHaveLength(1);
	});

	it('uses the final beat of a montage for actor grounding', () => {
		const ctx = context();
		ctx.entities.push(
			entity('npc_sona', 'character', 'Sona Sitri', 'The student council president.', { present: false }),
			entity('npc_amaterasu', 'character', 'Amaterasu', 'The sun goddess beside the player.', { present: false }),
		);
		ctx.recentEntries[1] = row({
			id: 'narration_1', storyId: 'story_test', type: 'narration',
			content: '[ Tamegura - Inner Residence, Bedroom ]\n\nSona Sitri signs the repair report at Kuoh.\n\nTuesday passes in rain.\n\nWednesday passes quietly.\n\nThursday brings a distant letter.\n\nAmaterasu settles beside you in the bedroom.\n\nThe house is still around you both.',
			position: 2, parentId: 'entry_1', branchId: null, metadata: {},
		});

		const prompt = buildTurnPrompt(ctx, packet('I remain beside her.'), 'entry_1');

		expect(prompt.prompt).toContain('Character npc_amaterasu / Amaterasu');
		expect(prompt.prompt).not.toContain('Character npc_sona / Sona Sitri');
		expect(prompt.prompt).not.toContain('Sona Sitri signs the repair report');
	});

	it('does not treat a reference-only comparison as current-scene presence', () => {
		const ctx = context();
		ctx.entities.push(
			entity('npc_amaterasu', 'character', 'Amaterasu', 'The sun goddess beside the player.', { present: false }),
			entity('npc_great_red', 'character', 'Great Red', 'A dragon who remains in the Dimensional Gap.', { present: false }),
		);
		ctx.recentEntries[1] = row({
			id: 'narration_1', storyId: 'story_test', type: 'narration',
			content: '[ Inner Residence, Nursery ]\n\nAmaterasu stands beside you at the cradle.\n\nYour diminished power is no longer enough to challenge Great Red.',
			position: 2, parentId: 'entry_1', branchId: null, metadata: {},
		});

		const prompt = buildTurnPrompt(ctx, packet('I answer Amaterasu.'), 'entry_1');

		expect(prompt.prompt).toContain('Character npc_amaterasu / Amaterasu');
		expect(prompt.prompt).not.toContain('Character npc_great_red / Great Red');
	});

	it('keeps an off-screen active party member available to the narrator', () => {
		const ctx = context();
		ctx.entities.push(entity('npc_scout', 'character', 'Nessa Vale', 'The party scout watches the road ahead.', {
			present: false,
			partyMember: true,
			partyRole: 'Scout',
		}));

		const prompt = buildTurnPrompt(ctx, packet('I ask Maera about the map.'), 'entry_1');

		expect(prompt.prompt).toContain('Character npc_scout / Nessa Vale');
		expect(prompt.prompt).toContain('active party member (Scout)');
	});

	it('includes rich canon cards for all exact scene actors', () => {
		const ctx = context();
		const actors = Array.from({ length: 5 }, (_, index) =>
			entity(`npc_actor_${index}`, 'character', `Scene Actor ${index}`, `Distinct scene actor ${index}.`, { present: true }),
		);
		ctx.entities.push(...actors);
		ctx.recentEntries[1] = row({
			id: 'narration_1', storyId: 'story_test', type: 'narration',
			content: `[ Great Hall ] ${actors.map((actor) => actor.name).join(', ')} wait around the table.`,
			position: 2, parentId: 'entry_1', branchId: null, metadata: {},
		});

		const prompt = buildTurnPrompt(ctx, packet('I study the room.'), 'entry_1');

		expect(prompt.prompt.match(/^Character npc_actor_/gm)).toHaveLength(actors.length);
		expect(prompt.prompt).toContain('Character npc_actor_4 / Scene Actor 4');
	});

	it('preserves durable player identity without repeating stale travel or relationship fields', () => {
		const ctx = context();
		ctx.entities[1] = entity(
			'pc_aurion',
			'character',
			'Aurion Belaerys',
			'A young Valyrian noble of House Belaerys. He is currently sailing toward Asshai. He is unattached and seeking a match.',
			{
				relationship: 'self',
				present: true,
				background: 'Dragonlord-trained courtier; presently heading to Asshai.',
			},
		);
		ctx.recentEntries[1] = row({
			id: 'narration_1', storyId: 'story_test', type: 'narration',
			content: '[ Imperial Residence - Private Room ] Mei-Lin closes the door. The two of you now have a small private room to yourselves.',
			position: 2, parentId: 'entry_1', branchId: null, metadata: {},
		});

		const prompt = buildTurnPrompt(ctx, packet('I answer Mei-Lin.'), 'entry_1');

		expect(prompt.prompt).toContain('A young Valyrian noble of House Belaerys');
		expect(prompt.prompt).not.toContain('sailing toward Asshai');
		expect(prompt.prompt).not.toContain('heading to Asshai');
		expect(prompt.prompt).not.toContain('unattached');
	});

	it('lets an exclusive current scene override a stale NPC present flag and action', () => {
		const ctx = context();
		ctx.entities.push(
			entity('npc_mei_lin', 'character', 'Mei-Lin', 'The emperor\'s daughter.', { present: true }),
			entity('npc_bu_gai', 'character', 'Bu Gai', 'The emperor.', {
				present: true,
				currentAction: 'Offers his daughter in marriage before the assembled court.',
			}),
		);
		ctx.recentEntries[1] = row({
			id: 'narration_1', storyId: 'story_test', type: 'narration',
			content: '[ Imperial Residence - Private Room ] Mei-Lin closes the door behind you. The two of you are alone together in the small private room.',
			position: 2, parentId: 'entry_1', branchId: null, metadata: {},
		});

		const prompt = buildTurnPrompt(ctx, packet('I answer Mei-Lin.'), 'entry_1', {
			sceneEntityIds: ['pc_aurion', 'npc_mei_lin', 'npc_bu_gai'],
			presentNpcIds: ['npc_mei_lin', 'npc_bu_gai'],
		});

		expect(prompt.prompt).toContain('Character npc_mei_lin / Mei-Lin');
		expect(prompt.prompt).not.toContain('Character npc_bu_gai / Bu Gai');
		expect(prompt.prompt).not.toContain('Offers his daughter in marriage before the assembled court');
	});
});

 it('makes room for an anchored GM note without clipping the last exchange or polluting stable identity', () => {
	const ctx = context();
	const [action,reply] = ctx.recentEntries;
	ctx.recentEntries = Array.from({length:6},(_,i)=>[
		{...action, id:`action_${i}`,position:2*i+1},
		{...reply, id:`reply_${i}`,parentId:`action_${i}`,position:2*i+2,content:`${reply.content} ${'The guard waited. '.repeat(70)} End ${i}.`},
	]).flat();
	const opts = {continuityTarget:8000,continuityInputRoom:16000, recentDialogueTokens:2400,
		wikiContextMarkdown:'# Wiki Context\nGM-only synthesis leads (curated), not authoritative.\nSource: curated/gate.md\nThe witness marked the eastern gate.'};
	const base = buildTurnPrompt(ctx,packet(),'next',opts);
	const extraReserveTokens = Math.max(0,8000 - base.continuity!.estimated + base.continuity!.dialogue - 1300);
	const unanchored = buildTurnPrompt(ctx,packet(),'next',{...opts,extraReserveTokens});
	expect(unanchored.continuity!.held).toContain('wiki');
	const prompt = buildTurnPrompt(ctx,packet(),'next',{...opts,extraReserveTokens,anchoredWiki:true});
	expect(prompt.dynamicPrompt).toContain('The witness marked the eastern gate.');
	expect(prompt.stableContext).not.toContain('eastern gate');
	expect(prompt.messages.at(-1)?.content).toContain('End 5.');
	expect(prompt.continuity!.overTarget).toBe(0);
 });
 it('retains detailed lore beyond the old 4000-character cap in the actual GM packet', () => {
	const lore = '# Wiki Context\n' + 'A city custom with its condition. '.repeat(220) + '\nOnly invited guests are exempt.';
	const prompt = buildTurnPrompt(context(), packet(), 'lore_test', { wikiContextMarkdown: lore });
	expect(prompt.prompt).toContain('Only invited guests are exempt.');
	expect(prompt.contextRecords.find(record => record.kind === 'wikiBlocks')).toBeDefined();
 });
 it('unifies identity, XML-scoped scene data, state, beliefs and actor memories once', () => {
	const ctx = context();
	const maera = ctx.entities.find(entity => entity.id === 'npc_maera')!;
	maera.state = {
		present: true,
		rank: 'Keeper of the archive',
		appearance: 'Silver hair and salt-stained robes.',
		personality: 'Patient and watchful.',
		speechStyle: 'Dry and guarded.',
		bio: 'She kept the harbor ledgers for thirty years.',
		goals: ['Protect her granddaughter.'],
		knownFacts: ['The silver key opens the chapel crypt.'],
		eventMemory: { saw: ['Saw the magistrate burn the ledger.'] },
		currentAction: 'Inspecting the map table.',
		conditions: [{ id: 'knee', name: 'Old knee injury', severity: 'minor' }],
		playerSheet: { hitPoints: { current: 8, max: 12 } },
	};
	ctx.entities.push(entity('item_key', 'item', 'Brass archive key', '', { ownerId: 'npc_maera', quantity: 1 }));
	ctx.beliefs = [row({ id: 'belief_maera', storyId: ctx.story.id, believerEntityId: 'npc_maera', subjectEntityId: null,
		belief: 'The silver key must stay hidden from the watch.', confidence: 0.8, visibility: 'player_known',
		evidenceEventIds: [], sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [] })] as TurnContext['beliefs'];
	ctx.sceneEvidence = {
		focus: { storyId: ctx.story.id, position: 2, revision: 1, playerId: 'pc_aurion', povId: null, locationId: 'loc_study',
			addressed: ['npc_maera'], tentative: [], topics: ['ledger'], open: [], ambiguous: 0 },
		cards: [{
			id: 'npc_maera', reason: 'addressed', paths: [], excluded: {},
			text: [
				'Only Maera Belaerys · addressed',
				'Role Keeper of the archive',
				'Identity The relevant grandmother. She kept the harbor ledgers for thirty years.',
				'Now [entry:narration_1] Maera studies the room.',
				'Condition Old knee injury',
				'Voice Dry and guarded.',
				'Disposition Patient and watchful.',
				'Wants Protect her granddaughter.',
				'Plan not established',
				'Optional [@culture/harbor ← library] Harbor custom cue',
			].join('\n'),
		}],
	};
	const retrieved = {
		...packet('I ask Maera about the ledger.'),
		packet: 'Only npc_maera [memory_maera] Maera remembers the harbor gate.\nThe ferry sailed earlier.',
		renderedItems: [{ id: 'memory_maera', text: 'Only npc_maera [memory_maera] Maera remembers the harbor gate.\nThe ferry sailed earlier.' }],
	};
	const prompt = buildTurnPrompt(ctx, retrieved, 'entry_current', {
		playerAction: 'I ask Maera Belaerys about the ledger.', presentNpcIds: ['npc_maera'],
		continuityTarget: 8000,
		wikiContextMarkdown: '# Wiki Context\nGM_WIKI_ONLY: Maera secretly serves the crown.',
	});
	for (const text of ['Only Maera Belaerys · addressed', 'Optional [@culture/harbor ← library] Harbor custom cue',
		'She kept the harbor ledgers for thirty years.', 'Dry and guarded.', 'Patient and watchful.',
		'The silver key opens the chapel crypt.', 'Saw the magistrate burn the ledger.',
		'HP: 8/12', 'Old knee injury', 'Brass archive key',
		'The silver key must stay hidden from the watch.', 'Maera remembers the harbor gate.']) {
		expect(prompt.prompt).toContain(text);
	}
	for (const text of ['Dry and guarded.', 'Patient and watchful.', 'The relevant grandmother.',
		'Protect her granddaughter.', 'Maera remembers the harbor gate.', 'The silver key must stay hidden from the watch.']) {
		expect(prompt.prompt.split(text)).toHaveLength(2);
	}
	expect(prompt.contextRecords.filter(record => record.kind === 'requiredActors' && record.id === 'npc_maera').length).toBeGreaterThan(0);
	expect(prompt.contextRecords.some(record => record.kind === 'beliefs' && record.id === 'belief_maera' && record.believerEntityId === 'npc_maera')).toBe(true);
	expect(prompt.contextRecords.some(record => record.kind === 'memoryNodes' && record.id === 'memory_maera')).toBe(true);
	expect(prompt.stableContext).not.toContain('Only Maera Belaerys · addressed');
	const actor = prompt.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
	expect(actor).toContain('Character npc_maera / Maera Belaerys');
	expect(actor).toContain('Optional [@culture/harbor ← library] Harbor custom cue');
	expect(actor).toContain('Maera remembers the harbor gate.');
	expect(actor.split('Maera remembers the harbor gate.')).toHaveLength(2);
	expect(actor).not.toContain('GM_WIKI_ONLY');
	expect(prompt.dynamicPrompt).toContain('GM_WIKI_ONLY');
});
it('keeps a custom character template with its scoped card, actor memory and narrator-only links separated once', () => {
	const ctx = context();
	const maera = ctx.entities.find(entity => entity.id === 'npc_maera')!;
	maera.state = {
		present: true,
		personality: 'Patient and watchful.',
		eventMemory: { did: ['Promised to keep Aurion hidden.'] },
		promptTemplate: [
			'Character {{id}} / {{name}}',
			'Personality: {{personality}}',
			'Memory:',
			'{{eventMemory}}',
		].join('\n'),
	};
	ctx.gmBrief = { storyId: ctx.story.id, currentTurn: 2, currentWorldTime: null, dueEvents: [], recentEvents: [], scheduledEvents: [],
		npcEvents: [{ npcEntityId: 'npc_maera', eventIds: ['event_secret'], summary: 'GM_SECRET_LINK_PLOT.', visibility: 'secret' }] };
	ctx.sceneEvidence = {
		focus: { storyId: ctx.story.id, position: 2, revision: 1, playerId: 'pc_aurion', povId: null, locationId: 'loc_study',
			addressed: ['npc_maera'], tentative: [], topics: ['gate'], open: [], ambiguous: 0 },
		cards: [{ id: 'npc_maera', reason: 'addressed', paths: [], excluded: {},
			text: 'Only Maera Belaerys · addressed\nRole SCOPED_CARD_MARKER\nIdentity The relevant grandmother.' }],
	};
	const retrieved = {
		...packet('I ask Maera about the harbor gate.'),
		packet: 'Only npc_maera [memory_maera] Maera remembers the harbor gate.',
		renderedItems: [{ id: 'memory_maera', text: 'Only npc_maera [memory_maera] Maera remembers the harbor gate.' }],
	};
	const prompt = buildTurnPrompt(ctx, retrieved, 'entry_current', {
		playerAction: 'I ask Maera Belaerys about the harbor gate.', presentNpcIds: ['npc_maera'],
	});
	expect(prompt.prompt).toContain('Character npc_maera / Maera Belaerys');
	expect(prompt.prompt).toContain('Personality: Patient and watchful.');
	expect(prompt.prompt).toContain('- did: Promised to keep Aurion hidden.');
	expect(prompt.prompt).not.toContain('{{eventMemory}}');
	expect(prompt.prompt).toContain('SCOPED_CARD_MARKER');
	expect(prompt.prompt).toContain('Maera remembers the harbor gate.');
	expect(prompt.prompt).toContain('[secret narrator-only] linked: GM_SECRET_LINK_PLOT.');
	expect(prompt.prompt.split('SCOPED_CARD_MARKER')).toHaveLength(2);
	expect(prompt.prompt.split('Maera remembers the harbor gate.')).toHaveLength(2);
	const actor = prompt.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
	expect(actor).toContain('Character npc_maera / Maera Belaerys');
	expect(actor).toContain('Personality: Patient and watchful.');
	expect(actor).toContain('- did: Promised to keep Aurion hidden.');
	expect(actor).toContain('SCOPED_CARD_MARKER');
	expect(actor).toContain('Maera remembers the harbor gate.');
	expect(actor.split('SCOPED_CARD_MARKER')).toHaveLength(2);
	expect(actor.split('Maera remembers the harbor gate.')).toHaveLength(2);
	expect(actor).not.toContain('GM_SECRET_LINK_PLOT');
	expect(actor).not.toContain('[secret narrator-only]');
});
 it('keeps GM-only wiki notes and secret links out of unified actor context', () => {
	const ctx = context();
	const maera = ctx.entities.find(entity => entity.id === 'npc_maera')!;
	maera.state = { present: true, personality: 'Patient and watchful.', speechStyle: 'Dry and guarded.', knownFacts: ['The chapel key is hidden.'] };
	ctx.gmBrief = { storyId: ctx.story.id, currentTurn: 2, currentWorldTime: null, dueEvents: [], recentEvents: [], scheduledEvents: [],
		npcEvents: [{ npcEntityId: 'npc_maera', eventIds: ['event_secret'], summary: 'GM_SECRET_LINK_PLOT.', visibility: 'secret' }] };
	ctx.sceneEvidence = {
		focus: { storyId: ctx.story.id, position: 2, revision: 1, playerId: 'pc_aurion', povId: null, locationId: 'loc_study',
			addressed: ['npc_maera'], tentative: [], topics: ['key'], open: [], ambiguous: 0 },
		cards: [{ id: 'npc_maera', reason: 'addressed', paths: [], excluded: {},
			text: 'Only Maera Belaerys · addressed\nVoice Dry and guarded.\nRemembers The chapel key is hidden.' }],
	};
	const prompt = buildTurnPrompt(ctx, packet('I ask Maera about the key.'), 'entry_current', {
		playerAction: 'I ask Maera about the key.', presentNpcIds: ['npc_maera'],
		wikiContextMarkdown: '# Wiki Context\nGM_WIKI_ONLY: Maera secretly serves the crown.',
	});
	expect(prompt.prompt).toContain('[secret narrator-only] linked: GM_SECRET_LINK_PLOT.');
	expect(prompt.dynamicPrompt).toContain('GM_WIKI_ONLY: Maera secretly serves the crown.');
	expect(prompt.stableContext).not.toContain('GM_WIKI_ONLY');
	const actor = prompt.dialogueActorCards.find(card => card.id === 'npc_maera')!.text;
	expect(actor).toContain('Character npc_maera / Maera Belaerys');
	expect(actor).toContain('Dry and guarded.');
	expect(actor).toContain('The chapel key is hidden.');
	expect(actor).not.toContain('GM_WIKI_ONLY');
	expect(actor).not.toContain('GM_SECRET_LINK_PLOT');
	expect(actor).not.toContain('[secret narrator-only]');
});
