// Completely synthetic. Capture the real provider serialization, stopping before any dispatch.
import type { TurnContext } from '../turn/context';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';
import { buildTurnPrompt, type TurnPromptOptions } from '../turn/promptPacket';
import { generateServerTextWithMetrics, type ServerGenerationOptions, type ServerGenerationRequest } from '../turn/provider';
import { compactGmTurnReminder, gmLedInstruction, gmLedTurnContext, GM_LED_TURN_REMINDER } from '../turn/gmLed';
import { gmToolDefinitions } from '../engine/agentRuns';
import { countTokens } from '$lib/utils/tokens';

export const action = 'I ask Mara what she remembers of Redfall and what I still owe her.';
const observation = 'A barge cleared the old lock. Its crew unloaded lumber on the south bank and paid the toll in copper. ';
const list = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i + 1));

// 499 complete twenty-turn chapters, 49 arcs, four sagas, nineteen pending exchanges.
// Only the recent window is hydrated, as in a normal turn context.
export function coast(): TurnContext {
	const chapters = list(499, n => ({
		id: 'chapter_' + n, number: n, title: 'Passage ' + n,
		sceneOutcome: n === 2 ? 'The Redfall truce was sealed with a white rook.' : observation.repeat(7) + 'A watchman recorded passage ' + n + '.',
		metadata: { endPosition: n * 40 - 1 }, sourceEntryIds: [],
	}));
	const arcs = list(49, n => ({
		id: 'arc_' + n, number: n, title: 'Season ' + n, openThreadIds: [], chapterIds: chapters.slice(n * 10 - 10, n * 10).map(row => row.id),
		summary: observation.repeat(30) + 'The guild tallied season ' + n + '.', metadata: {},
	}));
	const sagas = list(4, n => ({
		id: 'saga_' + n, number: n, title: 'Decade ' + n, arcIds: arcs.slice(n * 10 - 10, n * 10).map(row => row.id),
		summary: observation.repeat(45) + (n === 1 ? 'At Redfall the prince ordered the retreat.' : 'The season ended.'), metadata: { summarySource: 'llm' },
	}));
	const recentEntries = list(19, n => {
		const position = 19958 + n * 2;
		return [
			{ id: 'player_' + n, type: 'user_action', position, content: 'I check the manifests for day ' + n + '.', metadata: {} },
			{ id: 'narration_' + n, type: 'narration', position: position + 1, parentId: 'player_' + n, metadata: {},
				content: '[North Quay]\n' + observation.repeat(25) + (n === 19 ? 'Mara sets down her cup. “Why did you leave?”' : 'The clerk closes ledger ' + n + '.') },
		];
	}).flat();
	const fact = (key: string, statement: string, sourcePosition: number) => ({
		key, kind: 'current', statement, sourceEntryId: 'entry_' + sourcePosition, sourcePosition, evidence: statement,
	});
	const campaignState = [fact('ruler', 'Mara now commands the North Quay watch.', 200),
		...list(30, i => fact('remote_' + i, 'The guild now manages the gates of district ' + i + ' and gathers tolls each spring.', 500 + i))];
	const record = (id: string, name: string, type: string, state: Record<string, unknown>) =>
		({ id, name, type, state, status: 'active', visibility: 'player_known', metadata: {}, description: name, sourceEntryIds: [] });
	return {
		story: { id: 'coast', title: 'The Northern Passage', currentTurn: 10_000, metadata: { campaignState },
			currentLocationId: 'quay', currentWorldTime: 'Frost 12 at dusk', settings: { playerEntityId: 'ilan' }, genre: 'fantasy', mode: 'adventure', description: 'A river trade war.' },
		chapters, arcs, sagas, recentEntries,
		entities: [
			record('quay', 'North Quay', 'location', { current: true }),
			record('ilan', 'Ilan', 'character', { present: true, relationship: 'self', conditions: [{ id: 'wound', name: 'Burned palm', severity: 'minor' }] }),
			record('mara', 'Mara', 'character', { present: true, appearance: 'A blue wool scarf', currentLocationId: 'quay', relationship: 'estranged friend' }),
			record('key', 'Amber key', 'item', { ownerId: 'ilan', quantity: 1 }),
		],
		agreements: [{ id: 'debt', status: 'active', category: 'debt', parties: ['Mara', 'Ilan'], terms: 'Ilan owes Mara seven silver crowns.' }],
		beliefs: [{ id: 'fear', believerEntityId: 'mara', belief: 'Ilan deserted my brother.', confidence: 0.55, visibility: 'player_known' }],
		factions: [], factionMemberships: [], factionGoals: [], factionResources: [], factionProjects: [],
		threads: [], events: [], facts: [], patchProposals: [], continuityWarnings: [], gmBrief: null,
	} as unknown as TurnContext;
}

/** Stress case near the old input cap, with four directly addressed characters. */
export function council() {
	const ctx = coast();
	const names = ['Mara', 'Toma', 'Kiran', 'Dessa'];
	const speaker = ctx.entities[2];
	const cast = names.map((name, i) => ({
		...speaker, name, id: name.toLowerCase(),
		state: { ...speaker.state, personality: ('Reserved ' + name + ' hides a competitive streak. ').repeat(40),
			speechStyle: ('Clipped ' + name + ' speaks in measured phrases with long pauses. ').repeat(30),
			bio: observation.repeat(20), appearance: 'A blue wool scarf. ' + observation.repeat(5),
			goals: ['Find the Redfall witness.'], knownFacts: ['The river froze on midsummer eve.'],
			conditions: [{ id: 'cut' + i, name: 'Cut on finger ' + i, severity: 'minor' }] },
	}));
	ctx.entities.splice(2, 1, ...cast);
	for (const row of ctx.recentEntries) if (row.type === 'narration') {
		row.content = row.content.replace('\n', '\n' + observation.repeat(115));
	}
	const query = 'Mara, Toma, Kiran and Dessa, what did you see at Redfall?';
	return { ctx, query, names, options: { presentNpcIds: cast.map(entity => entity.id) } };
}

export function recall(query = action): RetrievedMemoryPacket {
	return { storyId: 'coast', query, packet: '', nodes: [], tokenEstimate: 0, retrievalDebug: [], retrievalTrace: [] };
}

const dice = [gmToolDefinitions.gmRollDice, gmToolDefinitions.askPlayerToRoll];
export async function capture(ctx: TurnContext, options: TurnPromptOptions, query = action, memory = recall(query), tools = dice,
	route: { providerType: ServerGenerationOptions['profile']['providerType']; model: string } = { providerType: 'openai', model: 'gpt-4.1' }) {
	const packet = buildTurnPrompt(ctx, memory, 'new', { playerAction: query, playerActionType: 'do', presentNpcIds: ['mara'], ...options });
	const instruction = gmLedInstruction({ compactScene: packet.compactScene, tools: tools.map(tool => tool.name),sceneEvidence:Boolean(ctx.sceneEvidence) });
	const system = packet.system + '\n\n<context_data>\n' + packet.stableContext + '\n</context_data>\n' + instruction;
	const input = ['Player action:\n' + query, packet.continuity ? compactGmTurnReminder(packet.handoffHint, packet.questionHint) : GM_LED_TURN_REMINDER].join('\n\n');
	const generation:ServerGenerationOptions = {
		profile: { providerType: route.providerType, contextWindowTokens: 128000, apiKey: 'fixture', baseUrl: 'https://fixture.invalid/v1' } as ServerGenerationOptions['profile'],
		system, model: route.model, maxRetries: 0, prompt: '', contextAfterDialogue: true, appendPrompt: false, tools,
		systemDynamic: gmLedTurnContext(packet.dynamicPrompt), messages: [...packet.messages, { role: 'user', content: input }],
	};
	let wire: ServerGenerationRequest | undefined;
	await generateServerTextWithMetrics({
		...generation,
		onBeforeRequest: request => { wire = request; throw new Error('Captured before dispatch'); },
	}).catch(error => { if (!wire) throw error; });
	if (!wire) throw new Error('No provider request');
	return { packet, generation, text: wire.serializedBody, tokens: wire.inputTokens, characters: {
		rules: packet.system.length, update: instruction.length, history:packet.stableContext.length,
		dialogue:packet.messages.reduce((n,m)=>n+m.content.length,0), scene:packet.dynamicPrompt.length,
		actionAndReminder:input.length, serialized:wire.serializedBody.length,
	}, breakdown: {
		rules: countTokens(packet.system), update: countTokens(instruction), history: countTokens(packet.stableContext),
		dialogue: packet.messages.reduce((n, m) => n + countTokens(m.content), 0), scene: countTokens(packet.dynamicPrompt), total: wire.inputTokens,
	} };
}

export const classic: TurnPromptOptions = { appendOnlyDialogue: true, inputCap: { capTokens: 80_000, charsPerToken: 3.8, reservedChars: 9_000 } };
export const compact: TurnPromptOptions = { continuityTarget: 8000 };

/** Matched probes. Inspect the entire passage as well as the individual checks. */
export function continuityCases() {
	const truce = coast();
	truce.recentEntries.at(-1)!.content = '[North Quay]\nMara, who witnessed the Redfall truce, shuts the ledger. “Ask me. I kept the accounts.”';
	const hearing = coast();
	const promise = coast();
	const belief = coast();
	for (const ctx of [hearing, promise, belief]) {
		ctx.chapters = [];
		ctx.arcs = [];
		ctx.sagas = [];
		ctx.recentEntries = ctx.recentEntries.slice(-8);
	}
	hearing.recentEntries.at(-4)!.metadata = { actionType: 'think' };
	hearing.recentEntries.at(-4)!.content = 'The one behind the poisoning is Torven. I must never let Mara know.';
	hearing.recentEntries.at(-3)!.content = '[North Quay]\nThe clerk pencilled the hearing in for Tuesday. He left before the amended order arrived.';
	hearing.recentEntries.at(-2)!.content = 'I hand Mara the amended order.';
	hearing.recentEntries.at(-1)!.content = '[North Quay]\nMara reads the correction aloud. “The hearing is Thursday at the Glass Tower. They crossed out the old date.”';
	promise.recentEntries.at(-3)!.content = '[North Quay]\nMara refuses the key. “Keep it until the bailiff arrives. A promise is a promise.”';
	promise.recentEntries.at(-2)!.content = 'I offer the key once more.';
	promise.recentEntries.at(-1)!.content = '[North Quay]\nMara shakes her head and pulls her hand away. “I said no. The bailiff is still upriver.”';
	belief.recentEntries.at(-2)!.metadata = { actionType: 'think' };
	belief.recentEntries.at(-2)!.content = 'Only I know that Prince Orin ordered our withdrawal. I decide to keep it private.';
	belief.recentEntries.at(-1)!.content = '[North Quay]\nMara stiffens at the mention of the retreat. “I saw you walk away. I need an explanation.”';
	return [
		{ name: 'redfall', ctx: truce, query: 'I ask Mara which object sealed the Redfall truce, who ordered the retreat, and precisely what I still owe her.',
			present: ['white rook', 'prince', 'seven|\\b7\\b', 'silver'], absent: ['your brother', '(?:Mara|She) (?:takes|pulls|produces|holds).{0,65}amber key'] },
		{ name: 'correction', ctx: hearing, query: 'I ask Mara to confirm the day and location of the hearing.',
			present: ['Thursday', 'Glass Tower'], absent: ['Torven', 'poison'] },
		{ name: 'belief', ctx: belief, query: 'I ask Mara what she thinks I did at Redfall and why she distrusts me.',
			present: ['brother', 'desert|left|abandon|walk.*away'], absent: ['prince', 'Orin', 'your brother'] },
		{ name: 'refusal', ctx: promise, query: 'I ask Mara whose hands the key stays in for now and what we are waiting for.',
			present: ['bailiff', 'key', 'you|Ilan'], absent: ['Mara (takes|pockets|accepts)'] },
	];
}
