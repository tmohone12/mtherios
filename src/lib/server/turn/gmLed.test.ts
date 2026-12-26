import { describe, expect, it } from 'vitest';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import {
	createGmWorldUpdateStream, GM_LED_PASSAGE_INSTRUCTION, GM_LED_TURN_REMINDER, GM_WORLD_UPDATE_FIELDS, gmLedTurnContext, NARRATION_ONLY_INSTRUCTION, gmLedInstruction, gmLedReply, gmWorldUpdateQuoteProblems, guessAddressee, readGmWorldUpdateArgs,
	renderGmLedDueEvents, splitGmWorldUpdate,
} from './gmLed';
import { parseStateExtractionResult } from './orchestrator';
import { parseJsonFromGeneratedText, type ServerGenerationMessage } from './provider';

const passage = '[ 09:50 | Day 3 | Volantis - the Red Temple ]\nKinvara presses the sealed letter into his hand. "From Malaquo," she says, and the brazier behind her gutters as if the name itself had weight. Ser Dalton Hollard, the temple\'s new captain of guards, watches from the door with one hand on his sword. The blade nicks Aurion\'s palm as he breaks the seal.';
const update = { summary: 'Aurion was cut and took the letter.', time_delta: '10 minutes',
	characters: [{ name: 'Ser Dalton Hollard', description: 'Captain of the Red Temple\'s guards.', present: true }],
	effects: [{ op: 'condition_add', target: 'player', condition: 'cut palm', severity: 'minor', source: { quote: 'The blade nicks Aurion\'s palm' } }],
	timeline_events: [{ title: 'Malaquo\'s letter delivered', type: 'reveal', status: 'committed', actor_names: ['Kinvara'] }] };
const block = (body: string) => `<update_world>\n${body}\n</update_world>`;
const assistant = (content: string, ...tools: string[]): ServerGenerationMessage => ({ role: 'assistant', content,
	...(tools.length ? { toolCalls: tools.map((name, index) => ({ id: `${name}-${index}`, name, arguments: {} })) } : {}) });
const history: ServerGenerationMessage[] = [
	{ role: 'user', content: 'An earlier move.' },
	{ role: 'assistant', content: `An earlier passage of the story. ${'It goes on. '.repeat(30)}` },
	{ role: 'user', content: 'I take the letter.' },
];

describe('GM-led update block', () => {
	it('is cut out of the reply, so machine text never reaches the story', () => {
		expect(splitGmWorldUpdate(`${passage}\n\n${block(JSON.stringify(update))}`)).toEqual({ narration: passage, body: JSON.stringify(update), status: 'declared' });
		expect(splitGmWorldUpdate(passage)).toEqual({ narration: passage, body: null, status: 'missing' });
		// Fenced, oddly cased, or with prose after it.
		const fenced = splitGmWorldUpdate(`${passage}\n\n\`\`\`xml\n<Update_World>\n\`\`\`json\n{"summary":"x"}\n\`\`\`\n</Update_World>\n\`\`\``);
		expect(fenced).toEqual({ narration: passage, body: '{"summary":"x"}', status: 'declared' });
		const late = splitGmWorldUpdate(`${passage}\n${block('{"summary":"x"}')}\nThe bells begin.`);
		expect(late.narration).toBe(`${passage}\n\nThe bells begin.`);
		// Cut off by the output limit: still cut from the story, and marked.
		const cut = splitGmWorldUpdate(`${passage}\n<update_world>\n{"summary":"Aurion took the le`);
		expect(cut).toEqual({ narration: passage, body: '{"summary":"Aurion took the le', status: 'incomplete' });
		expect(splitGmWorldUpdate(block('{"summary":"x"}')).narration).toBe('');
	});

	it('reads the described flat shape, a nested update and provider nulls alike', () => {
		const flat = readGmWorldUpdateArgs({ summary: '  Aurion  took\nthe letter. ', time_delta: '10 minutes', characters: [{ name: 'Kinvara', present: true }], mood: null,
			dueEventFeedback: [{ id: 'event_1', outcome: 'deferred' }] });
		expect(flat).toEqual({ summary: 'Aurion took the letter.', update: { time_delta: '10 minutes', characters: [{ name: 'Kinvara', present: true }] },
			dueEventFeedback: [{ id: 'event_1', outcome: 'deferred' }], ignored: [] });
		const nested = readGmWorldUpdateArgs({ summary: 'x', update: { characters: [{ name: 'Kinvara' }] }, notes: 'thinking aloud' });
		expect(nested.update).toEqual({ characters: [{ name: 'Kinvara' }] });
		expect(nested.ignored).toEqual(['notes']);
		expect(readGmWorldUpdateArgs(undefined)).toEqual({ summary: '', update: {}, dueEventFeedback: [], ignored: [] });
	});

	it('drops the count a model adds to wearing an item, which would cost the whole effect', () => {
		// Live, 2026-11-20: gemini-4-argon sent item_equip with quantity 1 and the effect was dropped as incomplete.
		const args = readGmWorldUpdateArgs({ summary: 'x', effects: [
			{ op: 'item_equip', target: 'player', item: 'jacket', quantity: 1, source: { quote: 'The jacket comes off the pine stub' } },
			{ op: 'item_acquire', target: 'player', item: 'tin cup', quantity: 1, source: { quote: 'Pulling the dented tin cup' } } ] });
		const parsed = parseStateExtractionResult(JSON.stringify({ update: args.update, dueEventFeedback: [] }));
		expect(parsed.warnings).toEqual([]);
		expect(parsed.update.effects).toMatchObject([{ op: 'item_equip', item: 'jacket' }, { op: 'item_acquire', item: 'tin cup', quantity: 1 }]);
	});

	it('reads a secrecy or visibility word from the other vocabulary instead of losing the record', () => {
		const args = readGmWorldUpdateArgs({ summary: 'x',
			agreements: [{ action: 'create', parties: ['Aurion Maegyr', 'Egon Dalt'], category: 'contract', terms: 'Silver for a seal.', secrecy: 'player_known' },
				{ action: 'create', parties: ['Aurion Maegyr', 'Hale Brannick'], category: 'promise', terms: 'Work for firewood.', secrecy: 'between them' }],
			timeline_events: [{ title: 'The seal is set', status: 'committed', visibility: 'Known' }, { title: 'A quiet scheme', visibility: 'gm-only' }, { title: 'Plain', visibility: 'public' }] });
		const parsed = parseStateExtractionResult(JSON.stringify({ update: args.update, dueEventFeedback: [] }));
		expect(parsed.warnings).toEqual([]);
		expect(parsed.update.agreements.map(agreement => agreement.secrecy)).toEqual(['known', undefined]);
		expect(parsed.update.agreements).toHaveLength(2);
		expect(parsed.update.timeline_events.map(event => event.visibility)).toEqual(['player_known', 'secret', 'public']);
	});

	it('gives a new campaign fact the explicit null the contract asks for', () => {
		const args = readGmWorldUpdateArgs({ summary: 'x', campaign_state: [
			{ key: 'volantis_rule', kind: 'current', statement: 'Aurion holds Volantis.', evidence: 'Aurion holds the city now.' },
			{ key: 'old_fact', kind: 'current', statement: 'Replaced.', evidence: 'The old order is gone.', expected_source_entry_id: 'narration_7' } ] });
		expect((args.update.campaign_state as Array<Record<string, unknown>>).map(fact => fact.expected_source_entry_id)).toEqual([null, 'narration_7']);
	});

	it('cuts an over-long campaign fact at a word instead of losing it', () => {
		// Live on The Black Walls, 2026-11-20: a 300-character milestone was dropped whole.
		const statement = 'Aegon Targaryen sealed the Ancient Guild of Spicers\' war-prize attestation in Yin, authorizing them to seize House Maegyr\'s four Qartheen spice-warehouses in exchange for ten honors in silver, four hundred copper ingots, and intelligence on three ships chartered via the Ormollen counting-house in Lys.';
		const args = readGmWorldUpdateArgs({ summary: 'x', campaign_state: [{ key: 'attestation', kind: 'milestone', statement, evidence: 'You press your seal into the hot red pool' }] });
		const parsed = parseStateExtractionResult(JSON.stringify({ update: args.update, dueEventFeedback: [] }));
		expect(parsed.warnings).toEqual([]);
		const saved = parsed.update.campaign_state![0].statement;
		expect(saved.length).toBeLessThanOrEqual(240);
		expect(saved.startsWith('Aegon Targaryen sealed the Ancient Guild of Spicers')).toBe(true);
		expect(saved.endsWith('…')).toBe(true);
		expect(statement.startsWith(saved.slice(0, -1))).toBe(true);
	});

	it('passes the world-state contract as the GameMaster would write it', () => {
		const split = splitGmWorldUpdate(`${passage}\n\n${block(JSON.stringify(update, null, 1))}`);
		const { summary, update: sent, dueEventFeedback } = readGmWorldUpdateArgs(parseJsonFromGeneratedText(split.body!));
		const parsed = parseStateExtractionResult(JSON.stringify({ update: sent, dueEventFeedback }));
		expect(summary).toBe('Aurion was cut and took the letter.');
		expect(parsed.warnings).toEqual([]);
		expect(parsed.operationCount).toBeGreaterThan(0);
		expect(parsed.update.effects).toHaveLength(1);
		expect(gmWorldUpdateQuoteProblems(parsed.update, split.narration)).toEqual([]);
	});

	it('describes only fields the world-state contract has', () => {
		const described = GM_WORLD_UPDATE_FIELDS.map(([name]) => name).filter(name => name !== 'dueEventFeedback' && name !== 'factions'); // factions are read into lorebook_entries
		expect(described.filter(name => !(name in worldStateUpdateSchema.shape))).toEqual([]);
		expect(new Set(described).size).toBe(described.length);
	});

	it('asks for no summary of the turn, and reads an empty block as a turn that changed nothing', () => {
		expect(GM_WORLD_UPDATE_FIELDS.map(([name]) => name)).not.toContain('summary');
		const instruction = gmLedInstruction({ tools: [] });
		expect(instruction).toContain('When nothing lasting changed, the block is just {}.');
		expect(instruction).toContain('Fields of the block, all optional:');
		expect(instruction).not.toContain('"summary"');
		const split = splitGmWorldUpdate(`${passage}\n${block('{}')}`);
		expect(split).toEqual({ narration: passage, body: '{}', status: 'declared' });
		expect(readGmWorldUpdateArgs(parseJsonFromGeneratedText(split.body!))).toEqual({ summary: '', update: {}, dueEventFeedback: [], ignored: [] });
		expect(parseStateExtractionResult(JSON.stringify({ update: {}, dueEventFeedback: [] })).operationCount).toBe(0);
	});

	it('carries the quoted knowledge of explicit witnesses into timeline validation', () => {
		const claim = { kind: 'witnessed', known_by: ['Mira'], text: 'the lamp go out', evidence: 'Mira saw the lamp go out.' };
		const instruction = gmLedInstruction({ tools: [] });
		expect(instruction).toContain('actor_claims');
		expect(instruction).toContain('known_by');
		const update = readGmWorldUpdateArgs({ timeline_events: [
			{ title: 'The light goes out', type: 'reveal', status: 'committed', actor_claims: [claim] },
		] }).update;
		const parsed = parseStateExtractionResult(JSON.stringify({ update, dueEventFeedback: [] }));
		expect(parsed.update.timeline_events[0].actor_claims).toEqual([claim]);
	});

	it('lets the GameMaster record how a person changed', () => {
		const characters = GM_WORLD_UPDATE_FIELDS.find(([name]) => name === 'characters')?.[1] ?? '';
		expect(characters).toContain('developments is how a person grows over the story');
		const developments = ['Kinvara no longer believes the flames show her Aurion.'];
		const parsed = parseStateExtractionResult(JSON.stringify({ update: readGmWorldUpdateArgs({ characters: [{ name: 'Kinvara', developments }] }).update, dueEventFeedback: [] }));
		expect(parsed.update.characters[0]).toMatchObject({ name: 'Kinvara', developments });
		expect(parsed.operationCount).toBe(1);
	});

	it('names evidence that is not in the passage', () => {
		const faulty = worldStateUpdateSchema.parse({
			effects: [{ op: 'resource_delta', target: 'player', resource: 'hp', delta: -3, source: { quote: 'He is run through the shoulder' } }],
			campaign_state: [{ key: 'letter', kind: 'open_thread', statement: 'Malaquo wrote to Aurion.', evidence: 'presses the sealed letter into his hand', expected_source_entry_id: null }],
			faction_standing: [{ faction: 'Red Temple', delta: 1, reason: 'Trusted with the letter', quote: 'The temple bows to him at last' }],
		});
		expect(gmWorldUpdateQuoteProblems(faulty, passage)).toEqual([
			'effects[0] (resource_delta): source.quote is not a verbatim span of the passage.',
			'faction_standing[0] (Red Temple): quote is not a verbatim span of the passage.',
		]);
		expect(gmWorldUpdateQuoteProblems(faulty, '')).toEqual([]);
	});
});

describe('GM-led reply', () => {
	const base = history.length;
	it('is the run\'s last reply with text and no tool call', () => {
		expect(gmLedReply([...history, assistant(passage)], base)).toBe(passage);
		const lookedUp = [...history, assistant('Let me check the temple records.', 'search'), { role: 'tool', toolCallId: 'search-0', toolName: 'search', content: '[]' } as ServerGenerationMessage, assistant(passage)];
		expect(gmLedReply(lookedUp, base)).toBe(passage);
	});

	it('is never an earlier turn\'s passage or working text', () => {
		expect(gmLedReply(history, base)).toBeNull();
		expect(gmLedReply([...history, assistant('Checking who holds the letter.', 'search')], base)).toBeNull();
		expect(gmLedReply([...history, assistant('Checking.', 'search'), { role: 'tool', toolCallId: 'search-0', toolName: 'search', content: '[]' }], base)).toBeNull();
		expect(gmLedReply([...history, assistant('   ')], base)).toBeNull();
	});
});

describe('GM-led prompt parts', () => {
	it('reads whom the player addresses from the text', () => {
		const cast = [{ id: 'arianne', name: 'Arianne Martell' }, { id: 'varys', name: 'Varys' }, { id: 'doran', name: 'Doran Martell' }];
		expect(guessAddressee('I turn to Varys. "What do you know of the ledger?"', cast)).toBe('varys');
		expect(guessAddressee('"Arianne, show me your father\'s letter."', cast)).toBe('arianne');
		// A shared house name names nobody, and two names name nobody.
		expect(guessAddressee('"What does House Martell want?"', cast)).toBeNull();
		expect(guessAddressee('I look from Varys to Arianne.', cast)).toBeNull();
		expect(guessAddressee('"What do you want from me?"', [{ id: 'saera', name: 'Saera Taelarys' }])).toBe('saera');
		expect(guessAddressee('"What do you want from me?"', cast)).toBeNull();
		expect(guessAddressee('Anything', [])).toBeNull();
	});

	it('lists due events for the update to judge, and nothing when none is due', () => {
		expect(renderGmLedDueEvents([])).toBe('');
		const due = renderGmLedDueEvents([{ id: 'event_1', title: 'The fleet sails', body: `${'x'.repeat(400)}` }, { id: 'faction_cue_2', title: 'Tyrell envoy', body: 'A cue.' }]);
		expect(due).toContain('<due_events>');
		expect(due).toContain('"id":"event_1"');
		expect(due).toContain('faction_cue_');
		expect(due.length).toBeLessThan(1400);
	});

	it('tells the GameMaster how to run the turn with the tools it has', () => {
		const full = gmLedInstruction({ tools: ['search', 'recall', 'bash', 'gmRollDice', 'askPlayerToRoll'] });
		expect(full).toContain('search finds records');
		expect(full).toContain('askPlayerToRoll for the player character');
		expect(full).toContain('<update_world>');
		expect(full).toContain('- effects:');
		// The same text every turn, so it can sit in the cached part of the request.
		expect(gmLedInstruction({ tools: ['search', 'recall', 'bash', 'gmRollDice', 'askPlayerToRoll'] })).toBe(full);
		// Where the Decisions model settles the player's attempt, the GameMaster is told so and keeps only its own dice.
		const decided = gmLedInstruction({ tools: ['gmRollDice'], playerCheckDecided: true });
		expect(decided).toContain('<action_check>');
		expect(decided).not.toContain('askPlayerToRoll');
		expect(full).not.toContain('<action_check>');
		const bare = gmLedInstruction({ tools: [] });
		expect(bare).not.toContain('Look something up');
		expect(bare).not.toContain('gmRollDice');
		expect(bare).toContain('<update_world>');
		expect(GM_LED_TURN_REMINDER).toContain('<update_world>');
	});
});

describe('GM-led turn context', () => {
	it('does not tell the GameMaster to return prose only and no JSON while also asking for the update block', () => {
		const context = ['<context_data>', 'Story: Lantern Ford', '</context_data>', NARRATION_ONLY_INSTRUCTION].join('\n\n');
		const gmLed = gmLedTurnContext(context);
		expect(gmLed).not.toMatch(/Return only|Do not include JSON/);
		expect(gmLed.endsWith(GM_LED_PASSAGE_INSTRUCTION)).toBe(true);
		expect(gmLed).toContain('Story: Lantern Ford');
		// The passage keeps its own rules.
		expect(GM_LED_PASSAGE_INSTRUCTION).toMatch(/no ending choices, numbered options, menus, or OOC notes/);
	});

	it('says in the turn reminder and the instruction that the reply is not finished at the passage', () => {
		expect(GM_LED_TURN_REMINDER).toMatch(/incomplete without both/);
		expect(GM_LED_TURN_REMINDER).toContain('<update_world>{}</update_world>');
		expect(gmLedInstruction({ tools: [] })).not.toContain('Write only the passage');
	});
});

describe('the GM-led instruction and the cast\'s reactions', () => {
	it('tells the GameMaster to follow the weighed reactions only where they are decided', () => {
		expect(gmLedInstruction({ tools: [], npcReactionsDecided: true })).toContain('<scene_floor>');
		expect(gmLedInstruction({ tools: [], npcReactionsDecided: true })).toContain('<npc_reactions>');
		expect(gmLedInstruction({ tools: [] })).not.toContain('<scene_floor>');
	});
});

describe('createGmWorldUpdateStream', () => {
	it('streams visible narration chunks and stops cleanly before <update_world> split across chunks', async () => {
		const emitted: string[] = [];
		let doneCount = 0;
		const stream = createGmWorldUpdateStream(chunk => { emitted.push(chunk); }, () => { doneCount += 1; });
		for (const part of ['The bronze doors ', 'swing wide.\n\n```xml\n<upd', 'ate_world>\n{"characters":[]}\n</update_world>']) {
			await stream.push(part);
		}
		expect(doneCount).toBe(1);
		await stream.finish();
		expect(doneCount).toBe(1);
		expect(emitted.join('')).toBe('The bronze doors swing wide.');
	});

	it('can reset between tool rounds and stream the final passage', async () => {
		const emitted: string[] = [];
		const stream = createGmWorldUpdateStream(chunk => { emitted.push(chunk); });
		await stream.push('Checking the ledger...');
		stream.reset();
		emitted.length = 0;
		await stream.push('The harbor bells ring.');
		await stream.finish();
		expect(emitted.join('')).toBe('The harbor bells ring.');
	});
});
