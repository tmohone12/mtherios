import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ generate: vi.fn(), log: vi.fn(), modelVersion: '', reasoning: 'low', secret: 'test',
	clearStore: () => {}, resolved: null as unknown, gameMaster: null as unknown, gmLedTask: vi.fn() }));
vi.mock('./summaryCheckpoints', async importOriginal => {
	const actual = await importOriginal<typeof import('./summaryCheckpoints')>();
	const { memorySummaryCheckpointStore } = await import('./summaryCheckpoints.testSupport');
	const memory = memorySummaryCheckpointStore(); mocks.clearStore = () => memory.rows.clear();
	return { ...actual, withSummaryCheckpoint: <T>(input: Parameters<typeof actual.withSummaryCheckpoint<T>>[0], generate: () => Promise<T>) => actual.withSummaryCheckpoint(input, generate, memory.store) };
});
// The Summaries task with two explicitly configured fallback profiles; nothing falls
// back to the Classifier or GameMaster role implicitly.
vi.mock('$lib/server/engine/llmSettings', () => ({
	resolveServiceGeneration: vi.fn(async () => {
		if (mocks.resolved) return mocks.resolved;
		const service = (model: string) => ({
			profile: { providerType: 'nanogpt', baseUrl: 'https://example.invalid', apiKey: mocks.secret },
			generation: { model: model + mocks.modelVersion, reasoningEffort: mocks.reasoning, temperature: 0.3 },
		});
		return { ...service('same-model'), provenance: { limits: { maxRequests: 8 } },
			fallbacks: ['classifier', 'narrative'].map(model => ({ profileId: `${model}-fallback`, ...service(model) })) };
	}),
}));
// Null outside a GM-led story; a test sets mocks.gameMaster to play one.
vi.mock('$lib/server/engine/gmLedModels', () => ({ gmLedTaskGeneration: mocks.gmLedTask }));
vi.mock('$lib/server/engine/generationAccounting', () => ({ recordGenerationApiCalls: mocks.log, generationAttemptResult: (value: unknown) => value }));
vi.mock('$lib/server/turn/provider', () => ({ generateServerTextWithMetrics: mocks.generate,
	parseJsonFromGeneratedText: (text: string) => { try { return JSON.parse(text); } catch { return null; } } }));
import { SUMMARY_GENERATION_POLICY, generateChronologicalMemory, generateReadableNarrative, generateSagaMemory } from './summaryGeneration';
// Fixture sizes were written against a 50k-character prompt budget; scale them with the live budget.
const BUDGET = SUMMARY_GENERATION_POLICY.maxPromptChars;
const scaled = (count: number) => Math.ceil(count * BUDGET / 50_000);
beforeEach(() => { vi.clearAllMocks(); mocks.generate.mockReset(); mocks.log.mockReset(); mocks.clearStore(); mocks.modelVersion = ''; mocks.reasoning = 'low'; mocks.secret = 'test'; mocks.resolved = null;
	mocks.gameMaster = null; mocks.gmLedTask.mockImplementation(async () => mocks.gameMaster); });

it('keeps a standard backup of the same model behind a flex Summaries model', async () => {
	const profile = { providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'test' };
	const generation = { model: 'google/gemini-3.8-flash', reasoningEffort: 'low', temperature: 0.3 };
	mocks.resolved = { profile, generation: { ...generation, serviceTier: 'flex' }, provenance: { limits: { maxRequests: 8 } },
		fallbacks: [{ profileId: 'standard', profile, generation }, { profileId: 'flex-copy', profile, generation: { ...generation, serviceTier: 'flex' } }] };
	mocks.generate.mockRejectedValueOnce(new Error('Server LLM request failed (500): flex endpoint error'))
		.mockResolvedValueOnce({ model: 'google/gemini-3.8-flash', text: JSON.stringify({ title: 'Crossing', narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.', accounts: [{ sourceId: '1', summary: 'The party crossed the river.' }] }) });
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'arc', sources: [{ id: 'chapter-1', text: 'The party crossed the river.' }] });
	expect(result.accounts[0].sourceId).toBe('chapter-1');
	// The flex attempt, then its standard backup; the duplicate flex backup is skipped.
	expect(mocks.generate.mock.calls.map(([call]) => call.serviceTier ?? 'standard')).toEqual(['flex', 'standard']);
});

it.each(['chronological', 'readable'])('skips duplicate fallback endpoints and avoids nested retries for %s summaries', async kind => {
	mocks.generate.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ model: 'classifier', text: JSON.stringify({ title: 'Crossing', narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.', accounts: [{ sourceId: '1', summary: 'The party crossed the river.' }] }) });
	const input = { storyId: 'test', kind: 'arc' as const, sources: [{ id: 'chapter-1', text: 'The party crossed the river.' }] };
	if (kind === 'chronological') expect((await generateChronologicalMemory(input)).accounts[0].sourceId).toBe('chapter-1');
	else await generateReadableNarrative(input);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(mocks.generate.mock.calls.map(([call]) => call.model)).toEqual(['same-model', 'classifier']);
	for (const [call] of mocks.generate.mock.calls) expect(call.maxRetries).toBe(0);
});

it('classifies a truncated chapter object and retries with accounts first', async () => {
	mocks.generate.mockResolvedValueOnce({ model: 'memory', text: '{"accounts":[{"sourceId":"1","summary":"The party crossed the river."}],"narrative":"unfinished', finishReason: 'length' })
		.mockResolvedValueOnce({ model: 'classifier', text: JSON.stringify({ accounts: [{ sourceId: '1', summary: 'The party crossed the river and kept the agreed passage.' }],
			title: 'Crossing', narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.' }), finishReason: 'stop' });
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] });
	expect(result.accounts[0].sourceId).toBe('turn_1');
	expect(mocks.generate.mock.calls[1][0].prompt).toContain('Summary response did not contain a complete JSON object (finish_reason: length)');
	expect(mocks.log.mock.calls[0][0]).toMatchObject({ status: 'error', metadata: { finishReason: 'length' } });
});

it('recovers a failed full chapter only from complete accounts and a readable rewrite', async () => {
	const sources = [{ id: 'turn_a', text: 'Mara negotiated passage.' }, { id: 'turn_b', text: 'The captain accepted the agreed fare.' }];
	mocks.generate.mockRejectedValueOnce(new Error('memory unavailable'))
		.mockRejectedValueOnce(new Error('classifier unavailable'))
		.mockResolvedValueOnce({ model: 'narrative', text: '{"accounts":[', finishReason: 'length' })
		.mockResolvedValueOnce({ model: 'narrative', text: JSON.stringify({ title: 'The Passage',
			accounts: [{ sourceId: '1', summary: 'Mara negotiated passage with the captain.' },
				{ sourceId: '2', summary: 'The captain accepted the agreed fare and arranged boarding.' }],
			openThreads: ['Boarding remains ahead.'] }), finishReason: 'stop' })
		.mockResolvedValueOnce({ model: 'same-model', text: JSON.stringify({ narrative: 'Mara negotiated passage with the captain. The captain accepted the agreed fare and arranged boarding. The party now has a crossing ahead.' }) });
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(['turn_a', 'turn_b']);
	expect(result.narrative).toContain('arranged boarding');
	expect(result.openThreads).toEqual(['Boarding remains ahead.']);
	expect(mocks.generate).toHaveBeenCalledTimes(5);
	expect(mocks.generate.mock.calls[3][0].prompt).toContain('Do not write a narrative field');
	expect(mocks.generate.mock.calls[3][0].prompt).not.toContain('"narrative":"self-contained');
	expect(mocks.log.mock.calls.some(([call]) => call.operation === 'chapter.summary_accounts' && call.status === 'success')).toBe(true);
});

it('does not advance a chapter when the accounts fallback misses a source', async () => {
	mocks.generate.mockRejectedValueOnce(new Error('memory unavailable'))
		.mockRejectedValueOnce(new Error('classifier unavailable'))
		.mockResolvedValueOnce({ model: 'narrative', text: '{"accounts":[', finishReason: 'length' })
		.mockResolvedValueOnce({ model: 'narrative', text: JSON.stringify({ title: 'Incomplete',
			accounts: [{ sourceId: '1', summary: 'Mara negotiated passage with the captain.' }] }), finishReason: 'stop' });
	await expect(generateChronologicalMemory({ storyId: 'test', kind: 'chapter',
		sources: [{ id: 'turn_a', text: 'Mara negotiated passage.' }, { id: 'turn_b', text: 'The captain accepted.' }] }))
		.rejects.toThrow('accounts must cover every source');
	expect(mocks.generate).toHaveBeenCalledTimes(4);
});

it('builds a long chapter from validated smaller account windows without losing source coverage', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: ${'source detail '.repeat(scaled(250))}` }));
	const response = (count: number, label: string) => ({ model: 'same-model', finishReason: 'stop', text: JSON.stringify({
		title: `${label} chapter`,
		narrative: `${label} follows the party through all recorded decisions, consequences, and changes in order, ending with their established situation rather than a projected outcome.`,
		accounts: Array.from({ length: count }, (_, index) => ({ sourceId: String(index + 1), summary: `${label} preserves the distinct outcome of source ${index + 1}.` })),
	}) });
	mocks.generate.mockResolvedValueOnce(response(10, 'first')).mockResolvedValueOnce(response(10, 'second'))
		.mockResolvedValueOnce(response(2, 'combined'));
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(mocks.generate).toHaveBeenCalledTimes(3);
	expect(mocks.generate.mock.calls.map(([call]) => (call.prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length)).toEqual([10, 10, 2]);
	expect(mocks.generate.mock.calls[2][0].prompt).not.toContain('source detail source detail');
	expect(mocks.generate.mock.calls[2][0].prompt).toContain('first preserves the distinct outcome of source 10.');
	expect(mocks.generate.mock.calls[2][0].prompt).toContain('second preserves the distinct outcome of source 10.');
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(result.accounts[0].summary).toContain('first preserves');
	expect(result.accounts[19].summary).toContain('second preserves');
});

it('recursively splits an oversized chapter and preserves all validated turn accounts', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: ${'evidence '.repeat(scaled(670))}` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		const count = (prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length;
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({
			title: `The continuing chapter ${prompt.match(/Turn (\d+):/)?.[1] ?? 'combined'}`,
			narrative: 'The first decisions led to further consequences, and the later decisions changed the situation while preserving the established sequence of events.',
			accounts: Array.from({ length: count }, (_, index) => ({ sourceId: String(index + 1), summary: `The distinct outcome of source ${index + 1} remains recorded.` })),
		}) };
	});
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate).toHaveBeenCalledTimes(7);
	expect(mocks.generate.mock.calls.map(([call]) => (call.prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length)).toEqual([5, 5, 2, 5, 5, 2, 2]);
	for (const [call] of mocks.generate.mock.calls) expect(call.prompt.length).toBeLessThanOrEqual(BUDGET);
});

it('clips one source larger than the whole budget to its opening and ending instead of blocking history', async () => {
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => completeResponse(prompt));
	const text = `Opening scene. ${'evidence '.repeat(scaled(6000))}Closing scene.`;
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', evidence: 'catalog', sources: [{ id: 'turn_1', text }] });
	expect(result.accounts.map(account => account.sourceId)).toEqual(['turn_1']);
	expect(mocks.generate).toHaveBeenCalledTimes(1);
	const prompt = mocks.generate.mock.calls[0][0].prompt as string;
	expect(prompt.length).toBeLessThanOrEqual(BUDGET);
	expect(prompt).toContain('Opening scene.');
	expect(prompt).toContain('Closing scene.');
	expect(prompt).toContain('middle of this turn omitted');
});

it('summarizes a whole 20-turn chapter in one request when it fits the budget', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: ${'narration detail '.repeat(330)}` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => completeResponse(prompt));
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources, evidence: 'thread catalog '.repeat(1300) });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate).toHaveBeenCalledTimes(1);
	expect(mocks.generate.mock.calls[0][0].maxTokens).toBe(SUMMARY_GENERATION_POLICY.summaryTokens);
});

it('splits a whole chapter whose answer keeps missing accounts instead of failing it for good', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: the party acts.` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		const count = (prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length;
		if (count < 20) return completeResponse(prompt);
		// The whole window comes back one account short from every service and the accounts pass.
		const response = JSON.parse(completeResponse(prompt).text);
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ ...response, accounts: response.accounts.slice(0, 19) }) };
	});
	const input = { storyId: 'test', kind: 'chapter' as const, sources };
	const result = await generateChronologicalMemory(input);
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate.mock.calls.map(([call]) => (call.prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length)).toEqual([20, 20, 20, 20, 10, 10, 2]);
	// A later job replays the stored whole-window failure and the split without new requests.
	await expect(generateChronologicalMemory(input)).resolves.toMatchObject({ accounts: result.accounts });
	expect(mocks.generate).toHaveBeenCalledTimes(7);
});

it('merges validated halves without a request when no combine fits the budget', async () => {
	const sources = Array.from({ length: 4 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: the party acts.` }));
	let half = 0;
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		const response = JSON.parse(completeResponse(prompt).text);
		half += 1;
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ ...response, title: `Half ${half}`, narrative: `${response.narrative} Half ${half} ends here.`,
			characters: [{ name: 'Mara', bullets: [`Mara acted in half ${half}.`] }], openThreads: [`Thread ${half}`], endingScene: `Scene ${half}` }) };
	});
	// Supporting evidence alone fills the budget, so the root splits and the combine cannot be sent.
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources, evidence: 'catalog '.repeat(Math.ceil(BUDGET / 8)) });
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(result.title).toBe('Half 1 / Half 2');
	expect(result.narrative).toContain('Half 1 ends here.');
	expect(result.narrative).toContain('Half 2 ends here.');
	expect(result.endingScene).toBe('Scene 2');
	expect(result.characters).toEqual([{ name: 'Mara', bullets: ['Mara acted in half 1.', 'Mara acted in half 2.'] }]);
	expect(result.openThreads).toEqual(['Thread 2', 'Thread 1']);
});

it('merges validated halves when every combine answer is unusable', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: ${'narration detail '.repeat(scaled(250))}` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		if (prompt.includes('consecutive chapter subwindows')) return { model: 'same-model', finishReason: 'length', text: '{"accounts":[' };
		const response = JSON.parse(completeResponse(prompt).text);
		// Halves never see the thread catalog; their thread directives must not reach the chapter.
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ ...response, newThreads: [{ title: 'Renamed catalog thread', currentState: 'open', significance: 'minor' }],
			threadChanges: [{ threadId: 'invented', action: 'advance', currentState: 'moved' }] }) };
	});
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(result.narrative).toContain('\n\n');
	expect(result.newThreads).toEqual([]);
	expect(result.threadChanges).toEqual([]);
});

it('splits a whole chapter whose answers come back empty', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: the party acts.` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => (prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length === 20
		? { model: 'same-model', finishReason: 'length', text: '' }
		: completeResponse(prompt));
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate.mock.calls.map(([call]) => (call.prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length)).toEqual([20, 20, 20, 20, 10, 10, 2]);
});

it('records one turn every model refuses from its own text so the chapter still completes', async () => {
	const sources = Array.from({ length: 4 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: the party acts.` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => prompt.includes('Turn 3: the party acts.')
		? { model: 'same-model', finishReason: 'content_filter', text: '' }
		: completeResponse(prompt));
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(result.accounts[2].summary).toContain('no usable account');
	expect(result.accounts[2].summary).toContain('Turn 3: the party acts.');
});

it('splits a whole chapter that exceeds the model context allowance', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: the party acts.` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		if ((prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length === 20) throw new Error('Request exceeds the model context allowance: approximately 90000 input tokens + 32000 reserved output + 512 framing reserve > 64000.');
		return completeResponse(prompt);
	});
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate.mock.calls.map(([call]) => (call.prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length)).toEqual([20, 20, 20, 10, 10, 2]);
});

it('keeps validated whole-chapter accounts when only the readable prose keeps failing', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: the party acts.` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		if (prompt.includes('verified chronological accounts')) return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ narrative: 'Too short.' }) };
		const { narrative: _narrative, ...accountsOnly } = JSON.parse(completeResponse(prompt).text);
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify(accountsOnly) };
	});
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(result.narrative).toContain('Readable prose was unavailable');
	expect(result.narrative).toContain('- Source 20 established a distinct consequence.');
	// One whole-window summary, then the readable pass on each service; no split re-buys the facts.
	expect(mocks.generate.mock.calls.filter(([call]) => !call.prompt.includes('verified chronological accounts'))).toHaveLength(1);
});

it('gives a 32k-token summary request time to finish', async () => {
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => completeResponse(prompt));
	await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] });
	expect(mocks.generate.mock.calls[0][0].timeoutMs).toBeGreaterThanOrEqual(Math.ceil(SUMMARY_GENERATION_POLICY.summaryTokens / 84) * 1000);
});

it('rejects a length-limited response even when its JSON happens to parse', async () => {
	const complete = JSON.stringify({ title: 'Crossing', narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.',
		accounts: [{ sourceId: '1', summary: 'The party crossed the river.' }] });
	mocks.generate.mockResolvedValueOnce({ model: 'memory', text: complete, finishReason: 'length' })
		.mockRejectedValue(new Error('fallback unavailable'));
	await expect(generateChronologicalMemory({ storyId: 'test', kind: 'chapter',
		sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] }))
		.rejects.toThrow('history was not advanced');
	expect(mocks.log.mock.calls[0][0]).toMatchObject({ status: 'error', metadata: { finishReason: 'length' } });
});

it.each(['chapter', 'arc'] as const)('repairs missing %s prose from complete accounts without regenerating facts', async kind => {
	mocks.generate.mockResolvedValueOnce({ model: 'same-model', finishReason: 'stop', text: JSON.stringify({ title: 'Conditional passage',
		accounts: [{ sourceId: '1', summary: 'The captain permits passage only after a fare of seven coins is paid.' }] }) })
		.mockResolvedValueOnce({ model: 'same-model', finishReason: 'stop', text: JSON.stringify({ narrative: 'The captain permits passage only after a fare of seven coins is paid. The party waits at the river with that condition still unmet.' }) });
	const memory = await generateChronologicalMemory({ storyId: 'test', kind, sources: [{ id: 'original_source', text: 'The captain requires seven coins.' }] });
	expect(memory.accounts).toEqual([{ sourceId: 'original_source', summary: 'The captain permits passage only after a fare of seven coins is paid.' }]);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(mocks.generate.mock.calls[1][0].prompt).toContain(memory.accounts[0].summary);
	expect(mocks.generate.mock.calls[1][0].prompt).toContain('verified chronological accounts');
});

it('reuses checkpointed factual accounts after a transient prose-only failure', async () => {
	let recovering = false;
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		if (prompt.includes('verified chronological accounts')) {
			if (!recovering) throw new Error('provider unavailable');
			return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ narrative: 'The captain permits passage only after a fare of seven coins is paid. The party waits at the river with that condition still unmet.' }) };
		}
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ title: 'Conditional passage',
			accounts: [{ sourceId: '1', summary: 'The captain permits passage only after a fare of seven coins is paid.' }] }) };
	});
	const input = { storyId: 'test', kind: 'chapter' as const, sources: [{ id: 'original_source', text: 'The captain requires seven coins.' }] };
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ retryable: true });
	recovering = true;
	const memory = await generateChronologicalMemory(input);
	expect(memory.accounts[0].summary).toContain('seven coins');
	expect(mocks.generate.mock.calls.filter(([call]) => !call.prompt.includes('verified chronological accounts'))).toHaveLength(1);
});

it('splits oversized arcs and carries complete accounts into synthesis', async () => {
	const sources = Array.from({ length: 10 }, (_, index) => ({ id: `chapter_${index + 1}`, text: `Chapter ${index + 1}: ${'chapter evidence '.repeat(scaled(400))}` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		const count = (prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length;
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ title: 'An arc',
			narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.',
			accounts: Array.from({ length: count }, (_, index) => ({ sourceId: String(index + 1), summary: `Retained condition ${index + 1}: passage requires seven coins after boarding.` })) }) };
	});
	const memory = await generateChronologicalMemory({ storyId: 'test', kind: 'arc', sources });
	expect(memory.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate).toHaveBeenCalledTimes(3);
	expect(mocks.generate.mock.calls[2][0].prompt).toContain('Retained condition 5: passage requires seven coins after boarding.');
	for (const [call] of mocks.generate.mock.calls) expect(call.prompt.length).toBeLessThanOrEqual(BUDGET);
});

it('combines arc halves even when the model lists their inner chapter accounts', async () => {
	const sources = Array.from({ length: 9 }, (_, index) => ({ id: `chapter_${index + 1}`, text: `Chapter ${index + 1}: ${'chapter evidence '.repeat(scaled(450))}` }));
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		const count = (prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length;
		const combining = prompt.includes('consecutive arc subwindows');
		// When combining two subwindows, answer with one account per chapter (9), not per subwindow (2).
		return { model: 'same-model', finishReason: 'stop', text: JSON.stringify({ title: 'An arc',
			narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.',
			accounts: Array.from({ length: combining ? 9 : count }, (_, index) => ({ sourceId: String(index + 1), summary: `Chapter account ${index + 1} kept its consequences.` })) }) };
	});
	const memory = await generateChronologicalMemory({ storyId: 'test', kind: 'arc', sources });
	expect(memory.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate).toHaveBeenCalledTimes(3);
});

function completeResponse(prompt: string, model = 'same-model') {
	const count = (prompt.match(/^SOURCE \d+ \| sourceId:/gm) ?? []).length;
	return { model, finishReason: 'stop', text: JSON.stringify({ title: 'Verified journey',
		narrative: 'The party made the recorded decisions, preserved their agreements, and reached the established ending situation after the consequences unfolded.',
		accounts: Array.from({ length: count }, (_, index) => ({ sourceId: String(index + 1), summary: `Source ${index + 1} established a distinct consequence.` })) }) };
}

it('reuses validated subwindows after a later transient failure without repurchasing the successful half', async () => {
	const sources = Array.from({ length: 20 }, (_, index) => ({ id: `turn_${index + 1}`, text: `Turn ${index + 1}: ${'source detail '.repeat(scaled(250))}` }));
	let recovering = false;
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => {
		if (prompt.includes('Turn 11:') && !recovering) throw new Error('provider unavailable');
		return completeResponse(prompt);
	});
	await expect(generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources })).rejects.toMatchObject({ retryable: true });
	expect(mocks.generate.mock.calls.filter(([call]) => call.prompt.includes('Turn 1:'))).toHaveLength(1);
	recovering = true;
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(result.accounts.map(account => account.sourceId)).toEqual(sources.map(source => source.id));
	expect(mocks.generate.mock.calls.filter(([call]) => call.prompt.includes('Turn 1:'))).toHaveLength(1);
	expect(mocks.generate).toHaveBeenCalledTimes(6);
});

it('records a permanently failed source from its own text without rebuying it across jobs or supporting-fact changes', async () => {
	mocks.generate.mockResolvedValue({ model: 'same-model', text: '{"accounts":[', finishReason: 'length' });
	const input = { storyId: 'test', kind: 'chapter' as const, sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] };
	const unsummarized = { model: 'unsummarized', accounts: [{ sourceId: 'turn_1', summary: expect.stringContaining('The party crossed the river.') }] };
	await expect(generateChronologicalMemory(input)).resolves.toMatchObject(unsummarized);
	expect(mocks.generate).toHaveBeenCalledTimes(4);
	await expect(generateChronologicalMemory(input)).resolves.toMatchObject(unsummarized);
	await expect(generateChronologicalMemory({ ...input, evidence: 'A new unrelated catalog item.' })).resolves.toMatchObject(unsummarized);
	expect(mocks.generate).toHaveBeenCalledTimes(4);
	mocks.generate.mockImplementation(async ({ prompt }) => completeResponse(prompt));
	mocks.modelVersion = '-corrected';
	await expect(generateChronologicalMemory(input)).resolves.toMatchObject({ title: 'Verified journey' });
	expect(mocks.generate).toHaveBeenCalledTimes(5);
});

it('retries a transient provider without reissuing permanently failed fallback calls despite changing timeout details', async () => {
	let attempt = 0;
	mocks.generate.mockImplementation(async ({ model }: { model: string }) => {
		if (model === 'same-model') throw new Error(`provider unavailable at request-${++attempt}`);
		return { model, text: '{"accounts":[', finishReason: 'length' };
	});
	const input = { storyId: 'test', kind: 'chapter' as const, sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] };
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ retryable: true });
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ retryable: true });
	expect(mocks.generate.mock.calls.map(([call]) => call.model)).toEqual(['same-model', 'classifier', 'narrative', 'narrative', 'same-model']);
});

it('invalidates completions for changed sources, supporting context, and generation settings but excludes credentials', async () => {
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => completeResponse(prompt));
	const input = { storyId: 'test', kind: 'chapter' as const, sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] };
	await generateChronologicalMemory(input);
	await generateChronologicalMemory(input);
	mocks.secret = 'rotated-secret';
	await generateChronologicalMemory(input);
	expect(mocks.generate).toHaveBeenCalledTimes(1);
	await generateChronologicalMemory({ ...input, evidence: 'A different supporting catalog.' });
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	await generateChronologicalMemory({ ...input, sources: [{ ...input.sources[0], text: 'The party returned across the river.' }] });
	mocks.reasoning = 'high';
	await generateChronologicalMemory(input);
	expect(mocks.generate).toHaveBeenCalledTimes(4);
});

it('freezes the provider settings for an invocation while a generation is in flight', async () => {
	mocks.generate.mockImplementation(async ({ model, prompt }: { model: string; prompt: string }) => {
		if (model === 'same-model') { mocks.modelVersion = '-changed-during-request'; throw new Error('provider unavailable'); }
		return completeResponse(prompt, model);
	});
	await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] });
	expect(mocks.generate.mock.calls.map(([call]) => call.model)).toEqual(['same-model', 'classifier']);
});

it('halts provider fallbacks when accounting persistence fails', async () => {
	mocks.generate.mockImplementation(async ({ prompt }: { prompt: string }) => completeResponse(prompt));
	mocks.log.mockRejectedValue(new Error('Provider accounting receipt could not be saved; no provider retry was requested.'));
	const input = { storyId: 'test', kind: 'chapter' as const, sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] };
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ code: 'summary_checkpoint_accounting', retryable: false });
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ retryable: false });
	expect(mocks.generate).toHaveBeenCalledTimes(1);
});

it('halts fallbacks for a wrapped transport receipt persistence failure without relying on its inner cause', async () => {
	mocks.generate.mockRejectedValue(new Error('Provider attempt receipt could not be persisted: Unexpected receipt schema.'));
	const input = { storyId: 'test', kind: 'chapter' as const, sources: [{ id: 'turn_1', text: 'The party crossed the river.' }] };
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ code: 'summary_checkpoint_accounting', retryable: false });
	await expect(generateChronologicalMemory(input)).rejects.toMatchObject({ retryable: false });
	expect(mocks.generate).toHaveBeenCalledTimes(1);
});

it('combines oversized halves from their summaries and keeps every account', async () => {
	const big = (label: string) => `${label} ${'Long transcript detail. '.repeat(scaled(1300))}`;
	const sources = [{ id: 'turn_a', text: big('Mara boards.') }, { id: 'turn_b', text: big('The ship sails.') }];
	const half = (account: string, narrative: string) => ({ model: 'same-model', finishReason: 'stop', text: JSON.stringify({ title: 'Half', narrative,
		accounts: [{ sourceId: '1', summary: `${account} ${'Retained detail. '.repeat(scaled(1700))}` }] }) });
	mocks.generate
		.mockResolvedValueOnce(half('Mara boarded the ship.', 'Mara boards the ship at the harbor after paying the agreed fare to the captain, who promises passage north.'))
		.mockResolvedValueOnce(half('The ship sailed north.', 'The ship sails north toward Braavos with Mara aboard while the crew watches for the autumn storms ahead.'))
		.mockResolvedValueOnce({ model: 'same-model', finishReason: 'stop', text: JSON.stringify({ title: 'The Voyage North',
			narrative: 'Mara boards at the harbor and sails north toward Braavos.\n- At the harbor: she pays the agreed fare.\nNow: at sea, storms ahead.',
			accounts: [{ sourceId: '1', summary: 'Mara boards the ship.' }, { sourceId: '2', summary: 'The ship sails north.' }] }) });
	const result = await generateChronologicalMemory({ storyId: 'test', kind: 'chapter', sources });
	expect(mocks.generate).toHaveBeenCalledTimes(3);
	expect(result.title).toBe('The Voyage North');
	expect(result.accounts.map(account => account.sourceId)).toEqual(['turn_a', 'turn_b']);
	expect(result.accounts[0].summary).toContain('Retained detail.');
	const combinePrompt = mocks.generate.mock.calls[2][0].prompt as string;
	expect(combinePrompt).toContain('paying the agreed fare');
	expect(combinePrompt).not.toContain('Retained detail.');
});

it('writes a saga from whole arcs, retries a rejected answer once with the reason, and replays stored outcomes', async () => {
	const saga = { title: 'The Hidden Dragon', period: '296 AC',
		sections: [{ heading: 'The Journey East', text: 'Aurion sailed east with twenty ships and a thousand men, and at Leng Yi a seer foretold a hidden dragon.' },
			{ heading: 'Asshai and the Three Eggs', text: 'At Asshai a keeper gave Aurion a letter written before his birth, and a chest held three warm dragon eggs.' }],
		consequence: 'The expedition ended with the fleet lost and Aegon taken into the Between.',
		continuity: ['The red Yi Tish egg is not one of the three Asshai eggs.'], openThreads: ['Who wrote the Asshai letter?'] };
	mocks.generate.mockResolvedValueOnce({ model: 'same-model', text: JSON.stringify({ ...saga, sections: [] }), finishReason: 'stop' })
		.mockResolvedValueOnce({ model: 'same-model', text: JSON.stringify(saga), finishReason: 'stop' });
	const sources = [{ id: 'arc_1', label: 'Arc 1: Leng Yi (chapters 1-10)', text: `Arc overview:\n${'Aurion trades in Leng Yi. '.repeat(500)}arc one tail` },
		{ id: 'arc_2', label: 'Arc 2: Asshai (chapters 11-20)', text: 'Arc overview:\nAurion reaches Asshai. arc two tail' }];
	const result = await generateSagaMemory({ storyId: 'test', sources });
	expect(result).toMatchObject({ ...saga, model: 'same-model' });
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	const [first, second] = mocks.generate.mock.calls.map(([call]) => call);
	// Whole arcs, labelled, in order; nothing is cut.
	expect(first.prompt).toContain('ARC 1 | Arc 1: Leng Yi (chapters 1-10)');
	expect(first.prompt).toContain('arc one tail');
	expect(first.prompt.indexOf('arc one tail')).toBeLessThan(first.prompt.indexOf('ARC 2 | Arc 2: Asshai'));
	expect(first).toMatchObject({ model: 'same-model', responseFormat: 'json_object', maxRetries: 0 });
	expect(second.prompt).toContain('Previous attempt failed: The previous response failed the required JSON');
	expect(mocks.log.mock.calls.some(([call]) => call.operation === 'saga.summary' && call.status === 'success')).toBe(true);
	// A rerun of the same arcs reuses the stored saga without another request.
	await expect(generateSagaMemory({ storyId: 'test', sources })).resolves.toMatchObject({ title: 'The Hidden Dragon' });
	expect(mocks.generate).toHaveBeenCalledTimes(2);
});

it('moves a saga to the next service when a provider fails, and fails without writing when all answers are rejected', async () => {
	mocks.generate.mockRejectedValueOnce(new Error('timeout'))
		.mockResolvedValue({ model: 'classifier', text: JSON.stringify({ title: 'Untitled' }), finishReason: 'stop' });
	await expect(generateSagaMemory({ storyId: 'test', sources: [{ id: 'arc_1', label: 'Arc 1', text: 'Arc overview.' }] }))
		.rejects.toThrow('Saga summarization failed; the arcs stay in the prompt.');
	// same-model timed out (no answer, next service); classifier and narrative each rejected twice.
	expect(mocks.generate.mock.calls.map(([call]) => call.model)).toEqual(['same-model', 'classifier', 'classifier', 'narrative', 'narrative']);
});

const gmModel = { profile: { id: 'gm', providerType: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test' }, generation: { model: 'claude-opus-5-5', reasoningEffort: 'low', temperature: 0.3 } };
const arcAnswer = (model: string) => ({ model, text: JSON.stringify({ title: 'Crossing', narrative: 'The party crossed the river, negotiated passage, and reached the far bank with their agreement and companions intact.', accounts: [{ sourceId: '1', summary: 'The party crossed the river.' }] }) });

it('has the GameMaster model write a GM-led story\'s history, with the Summaries models behind it', async () => {
	mocks.gameMaster = gmModel;
	mocks.generate.mockResolvedValueOnce(arcAnswer('claude-opus-5-5'));
	const written = await generateChronologicalMemory({ storyId: 'gm-led', kind: 'chapter', sources: [{ id: 'turn-1', text: 'The party crossed the river.' }] });
	expect(mocks.gmLedTask).toHaveBeenCalledWith('gm-led', 'memory');
	expect(written.model).toBe('claude-opus-5-5');
	expect(mocks.generate.mock.calls.map(([call]) => [call.model, call.profile.id])).toEqual([['claude-opus-5-5', 'gm']]);
	// The request is logged under the task it did, with the model that did it.
	expect(mocks.log.mock.calls.at(-1)?.[0]).toMatchObject({ serviceId: 'memory', operation: 'chapter.summary', status: 'success', profile: { id: 'gm' } });

	// A GameMaster outage does not stop history: the Summaries model writes the arc.
	mocks.generate.mockReset();
	mocks.generate.mockRejectedValueOnce(new Error('Server LLM request failed (529): overloaded')).mockResolvedValueOnce(arcAnswer('same-model'));
	const backup = await generateChronologicalMemory({ storyId: 'gm-led', kind: 'arc', sources: [{ id: 'chapter-1', text: 'The party crossed the river.' }] });
	expect(mocks.gmLedTask).toHaveBeenLastCalledWith('gm-led', 'arcCondensation');
	expect(backup.model).toBe('same-model');
	expect(mocks.generate.mock.calls.map(([call]) => call.model)).toEqual(['claude-opus-5-5', 'same-model']);
});

it('has the GameMaster model write sagas too, and needs no Summaries model when it is there', async () => {
	mocks.gameMaster = gmModel;
	mocks.resolved = { profile: null, generation: {}, missingReason: 'Model configuration needed: Summaries has no model profile.', provenance: { limits: { maxRequests: 8 } } };
	const saga = { title: 'The Hidden Dragon', sections: [{ heading: 'The Journey East', text: 'Aurion sailed east with twenty ships and a thousand men, and at Leng Yi a seer foretold a hidden dragon.' }],
		consequence: 'The expedition ended with the fleet lost and Aegon taken into the Between.' };
	mocks.generate.mockResolvedValueOnce({ model: 'claude-opus-5-5', text: JSON.stringify(saga), finishReason: 'stop' });
	await expect(generateSagaMemory({ storyId: 'gm-led', sources: [{ id: 'arc_1', label: 'Arc 1', text: 'Arc overview.' }] })).resolves.toMatchObject({ title: 'The Hidden Dragon', model: 'claude-opus-5-5' });
	expect(mocks.gmLedTask).toHaveBeenCalledWith('gm-led', 'arcCondensation');
	expect(mocks.generate.mock.calls.map(([call]) => call.model)).toEqual(['claude-opus-5-5']);
	// Without either model the job still says what to configure.
	mocks.gameMaster = null;
	await expect(generateSagaMemory({ storyId: 'gm-led', sources: [{ id: 'arc_1', label: 'Arc 1', text: 'Arc overview.' }] })).rejects.toThrow('Model configuration needed');
});
