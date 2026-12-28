import * as coordinator from './orchestrator';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildProviderPromptCacheKey, NARRATOR_CACHE_TTL } from './orchestrator';

it('keeps the existing story-scoped cache key and narrator lifetime', () => {
 const input = { providerType: 'anthropic', model: 'fixture', storyId: 'a', stablePromptHash: '0123456789abcdef00', storyStaticHash: 'fedcba987654321000' };
 expect(buildProviderPromptCacheKey(input)).toBe('mtherios:v3:anthropic:fixture:a:0123456789abcdef:fedcba9876543210');
 expect(buildProviderPromptCacheKey({ ...input, storyId: 'b' })).not.toBe(buildProviderPromptCacheKey(input));
 expect(NARRATOR_CACHE_TTL).toBe('1h');
});

it('delegates narration without moving the final cancellation check into the recovery block', () => {
 const source = readFileSync('src/lib/server/turn/orchestrator.ts', 'utf8');
 const call = source.indexOf('await narrateTurn(');
 expect(call).toBeGreaterThan(0);
 const empty = source.indexOf('if (!narration.trim())', call);
 const abort = source.indexOf('throwIfAborted(options.signal)', empty);
 expect(empty).toBeGreaterThan(call);
 expect(abort).toBeGreaterThan(empty);
 expect(source.indexOf('await ensureSceneHeader(')).toBeGreaterThan(abort);
 const owner = readFileSync('src/lib/server/turn/turnNarration.ts', 'utf8');
 expect(owner).not.toMatch(/from ['"][^'"]*(?:orchestrator|agentRunGuard)['"]/);
});

it('isolates immediate classification between save and validation without coupling deferred jobs', () => {
 const source = readFileSync('src/lib/server/turn/orchestrator.ts', 'utf8');
 const call = source.indexOf('await runImmediateClassifierExtraction(');
 expect(source.indexOf('await persistTurnEntries(')).toBeGreaterThan(0);
 expect(call).toBeGreaterThan(source.indexOf('await persistTurnEntries('));
 const validation = source.indexOf("recorder.time('turn.validation.apply_update'");
 expect(validation).toBeGreaterThan(call);
 // Check the earliest invocation, including the transaction and fallback paths.
 expect(source.search(/\bapplyValidatedTurnUpdate\s*\(/)).toBeGreaterThan(validation);
 const owner = readFileSync('src/lib/server/turn/turnClassifier.ts', 'utf8');
 expect(owner).not.toMatch(/(?:orchestrator|agentRunGuard|applyValidatedTurnUpdate)/);
 for (const path of ['jobs/processor', 'turn/classifierDecisions', 'turn/classifierExtraction']) {
  expect(readFileSync(`src/lib/server/${path}.ts`, 'utf8')).not.toContain('/turnClassifier');
 }
});

it('uses one source for retrieved IDs and shared receipt fields across turn outcomes', () => {
 const source = readFileSync('src/lib/server/turn/orchestrator.ts', 'utf8');
 expect(source.match(/retrieved\.nodes\.map\(/g)).toHaveLength(1);
 expect(source.match(/situationSourceCount:/g)).toHaveLength(1);
});

it('exposes one neutral turn entry point without the retired name', () => {
 expect(coordinator).toHaveProperty('processTurn', expect.any(Function));
 expect(coordinator).not.toHaveProperty('processServerTurn');
});

it.each(['jobs/processor', 'turn/classifierDecisions'])('%s uses extraction without loading the turn coordinator', path => {
 const text = readFileSync(`src/lib/server/${path}.ts`, 'utf8');
 expect(text.match(/from ['"][^'"]*\/orchestrator['"]/g)).toBeNull();
 expect(text).toMatch(/from ['"][^'"]*\/classifierExtraction['"]/);
});
