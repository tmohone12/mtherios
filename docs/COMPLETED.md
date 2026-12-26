# MythEngine release notes

## #662 — player check routing

- Classic and Compact GM turns honor a positive Decisions routine assessment without rolling or showing a check card. If an attempted check times out or returns no usable answer, the GM judges it, using GM dice only when available and genuinely needed. Disabled or skipped checks keep ordinary player roll tools; independent world rolls are unchanged.

**Desktop pre-freeze interim (`880f99e`, reported).** Vitest passed 653/653, including all six Classic and Compact wire controls (routine, timeout, and disabled). PostgreSQL 16 checks (30 + 4) and the Chrome check passed. Svelte-check reported two errors because the narration input’s `Pick<NarrationSpecialists>` omitted `actionCheckUnavailable`: `turnNarration.ts:68:84` and `orchestrator.decisions.test.ts:139:43`. The correction adds that key to the `Pick` without changing runtime code or tests. Full Svelte-check and Vitest reruns on the corrected revision are pending; the disposable workspace lacks the project dependencies.

## P34–38 — Classic turn context, NPC Markdown and gameplay effects

- Classic turns scope recent history and faction context to the active scene. Parallel POVs keep their own context separate from the main scene and do not change the player character.
- Narration follows the speakers selected for the scene and honors GM checks already decided before narration. Terminal agreement and obligation states are recognized so closed obligations are not treated as active.
- Edit NPC personality and voice in Markdown: open **Lore → Characters → Edit entry → Edit personality & voice in Markdown**, then **Apply to draft** and **Save changes**. The editor uses the existing personality and voice fields. Entries with ambiguous section headings stay in the Classic editor.
- Gameplay effects skip duplicate resource changes, item transfers and item consumption when equivalent proposals cite the same uniquely identifiable action. Resource aliases such as `hp` and `health` count as the same resource for this comparison, without changing stored receipt keys. An accepted no-op cannot replay after a later change in the same extraction; invalid proposals do not block a later valid one. Separate actions still apply separately. No migration or extra model call is required for deduplication.

**Verification.** The prior snapshot passed 587 focused tests and built cleanly. An earlier isolated browser and PostgreSQL 16 check verified saving and reloading the NPC editor. The initial disposable PostgreSQL 16 run had two assertion failures: the expected receipt `after` objects omitted `max`. They now assert the complete `14/18` and `16/18` HP values. A focused in-memory adjudication check reproduced the two review regressions before the fix (2 failed, 2 controls passed); all 4 passed after the fix. PostgreSQL integration, including rollback, is pending on this revision: Vitest and PostgreSQL were unavailable in the workspace. No build or live benchmark was run on this revision.

**Desktop v5 prefreeze evidence (`65e7e91`).** Vitest passed 127/127; the synthetic settled-check bridge passed 4/4 against real PostgreSQL 16 with offline fake providers (no live provider calls). Saved Decisions and a native roll were retained; a marker alone was rejected on both paths. Svelte-check reported one error at `agentRuns.ts:1261:11`: the final filter widened the `['recall']` branch to `string[]`. The prefreeze correction types the tool selection before filtering without changing behavior. Type-check and build reruns are pending.

To rerun with dependencies installed and `TEST_DATABASE_URL` set to a disposable PostgreSQL 16 database whose name contains `test`:

```sh
npm run db:migrate -- --database-url "$TEST_DATABASE_URL"
MYTHENGINE_DATABASE_URL="$TEST_DATABASE_URL" SUMMARY_CHECKPOINT_TEST_DATABASE_URL="$TEST_DATABASE_URL" \
  npm test -- src/lib/server/turn/gameplayEffects.integration.test.ts
npm test -- src/lib/server/turn src/lib/utils/characterMarkdown.test.ts src/lib/stores/storyPromptPov.test.ts
```

## P33 — engine and client consolidation

- Preserved recent exchanges across chapter boundaries and separated turn preparation, narration, classification, persistence and recovery.
- Added migrations 0068–0070 for delivery agreements, private standing and rival preparation. Take a database and asset backup before updating. Older portable snapshots cannot represent all private records; unsupported operations are refused rather than silently dropping history.
- Retired unused generation services, workflow adapters and browser-cache wrappers. Kept both transcript URLs, Markdown wiki links and the active player-agency filter.
- Retired one-off campaign repair and seeding scripts. Their historical versions remain available through Git; they are not supported upgrade tools.

Verification on the integrated application snapshot: 87 planning/agency checks, 323 joined checks, 27 disposable PostgreSQL integration checks and 18 chapter lifecycle checks passed. Type checking and production build passed. Removing the agency filter in a disposable copy failed the regression test as expected. These were targeted checks, not an exhaustive or live-model test.
