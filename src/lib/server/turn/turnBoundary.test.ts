import * as coordinator from './orchestrator';
import { expect, it } from 'vitest';
 it('queues a matching vault refresh in the transaction for faction and gardener version bumps', () => {
  const source = readFileSync('src/lib/server/factions/workflow.ts','utf8');
  for (const name of ['saveWorkflow','saveGardener']) {
   const body = source.split(`async function ${name}(`)[1].split('return true;')[0];
   expect(body).toContain('enqueueStoryVaultSyncJob({ storyId, serverVersion: story.serverVersion + 1');
   expect(body).toContain('}, tx)');
  }
 });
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
	expect(source.indexOf('await persistTurnEntries(')).toBeGreaterThan(abort);
 const owner = readFileSync('src/lib/server/turn/turnNarration.ts', 'utf8');
 expect(owner).not.toMatch(/from ['"][^'"]*(?:orchestrator|agentRunGuard)['"]/);
});

it('requires GM gameplay before reserving a new turn and never schedules extraction', () => {
	const source = readFileSync('src/lib/server/turn/orchestrator.ts', 'utf8');
	const guard = source.indexOf('if (gmLedEligible(request))');
	expect(guard).toBeGreaterThan(source.indexOf('if (existing)'));
	expect(guard).toBeLessThan(source.indexOf('reserveTurnCommand(request,'));
	expect(source).not.toMatch(/runImmediateClassifierExtraction|deferredExtraction|enqueueTurnStateExtractionJob|turnMemoryEnvelope/);
	expect(source.indexOf('await persistTurnEntries(')).toBeLessThan(source.indexOf("recorder.time('turn.validation.apply_update'"));
});

it('applies GM state inside the narration transaction and never masks apply failure with an empty update', () => {
	const source = readFileSync('src/lib/server/turn/orchestrator.ts', 'utf8');
	expect(source).toMatch(/insideTransaction:\s*\(tx,\s*info\)\s*=>\s*applyGmTurnInTransaction\(tx,\s*info\.turnVersion\)/);
	const atomic = source.slice(source.indexOf('async function applyGmTurnInTransaction'), source.indexOf('entriesCommitted = true'));
	expect(atomic).toMatch(/await enqueueTurnProjectionJobs\(\{[^;]+\}, transaction\);/);
	expect(atomic).toMatch(/await enqueueStoryVaultSyncJob\(\{[^;]+\}, transaction\);/);
	expect(atomic).not.toContain('catch (');
	expect(source.match(/await enqueueTurnProjectionJobs\(/g)).toHaveLength(1);
	expect(source).not.toContain('The turn could not be resolved after the failed update');
	expect(source).not.toMatch(/if \(gmWorldUpdate && !stateApplySucceeded/);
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
