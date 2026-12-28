# Races and cultures in Lore

28 December 2026 UTC · Windows PC · `master` at `59109052968c08bc337d69056d7b38d2b34ee780` plus working tree changes. This follows the [Jade Cup implementation and model comparisons](scene-evidence-2026-12-27.md). The [author guide](../guides/scene-evidence.md#set-a-race-and-cultures-in-lore) covers the visible controls.

## What changed for a player

The first release left the authoring controls in the host CLI. It also passed a matching custom to the GM while omitting the race and culture names themselves. A reviewer reproduced the omission in the assembled request. Both problems are fixed in this build.

Open **Lore → Races & cultures**, or use the line below a character's name in **Lore → Characters**. **Story library** defines shared options. **Save character** applies the chosen options to one person. There are separate choices for race, bloodline and each culture's role. A new option created beside a field is selected in the draft immediately. Discarding that draft leaves the shared option available. Names and notes can be edited, unused definitions can be removed, and a child definition can override an inherited custom.

**Review examples → Add to story** is optional. The bundled [file](../../evals/scene/Character-Definitions.xml) matched the supplied XML byte for byte. It offers High Valyrian and Lengii, Dragonlord, the combined preset, Valyrian, Valyrian of the Saffron Straits and Court of Leng. It also carries a language, a religion and a house tradition. Adding those ten definitions excludes all four example people and their bindings. No example assignments or invented family proofs were installed in the player's campaign.

## How the brief reaches the GM

| Original goal | Result on this build |
| --- | --- |
| The sisters hear the same disclosure and can respond differently | In the synthetic scene, Aruaria has evidence about the eye and the wedding. Mhea has her own palace concerns. The request selects evidence for the addressed speaker and leaves the response to the GM. Giving a character a custom never requires obedience. |
| Preserve separate identity and personal judgment | The GM receives approved public ancestry and bloodline labels plus up to four culture labels, prioritizing those with a relevant note. The labels survive even without a matching note. Up to two applicable notes are optional. A tentative match gets no profile. Speaking High Valyrian, participating in a rite and belonging to a house do not establish bloodline, private faith or powers. |
| Prove relationships at the right time | The completed jade cup at `feast_707[0,35)` and the sibling record at `feast_703[0,29)` support the in-law path. It disappears before the wedding or on removal of a necessary link. The fire promise remains separate. An agreement alone cannot establish a completed wedding. |
| Protect private knowledge and keep changes small | The classifier compares the final narration with the pre-turn records. A question about watching Leng Ma proves only the question. Guarding the stairs or noticing a reaction confers no candle fact. The unchanged case produced an empty update and deferred the Asshai voyage with an empty evidence span. |
| Preserve model roles and cost boundaries | The editor and graph made zero inference calls. One normal GM dispatch in both flag states in the controlled replay. Repeating a completed turn made none. The existing fallback still uses extraction if the GM omits its update. The live PC retained its own GM and decision settings. |

The [first report](scene-evidence-2026-12-27.md#redacted-packet-excerpts) includes the GM and classifier excerpts and the expected deferred event. The current private prompt also includes the following line, verified in the serialized message.

```text
Ancestry "Lengii" · Culture (upbringing) "Court of Leng"
```

The independent reviewer found that line once in each of the three final requests. The wedding custom appeared once in the private exchange and zero times in the other two. In a separate question about bread prices, both compact and classic prompts kept the NPC's ancestry and two culture roles as well as the player's ancestry and bloodline, with zero customs. An uncertain spelling did not reveal an NPC profile. The classifier received no extra labels in the fixture.

## Measurements on the final source

The original private request captures were unavailable. The same frozen [synthetic fixture](../../src/lib/server/evals/jadeCup.ts) ran through the baseline and new paths. Numbers measure UTF-16 code units, including JSON framing for the serialized rows. No token estimate is used here. The six earlier live NanoGPT comparisons belong to the previous release. This follow-up did not resubmit those six requests.

| GM input | Private wedding | Public challenge | Quiet follow-up |
| --- | ---: | ---: | ---: |
| Scene | 2,098 → 1,429 | 1,980 → 1,056 | 2,098 → 1,335 |
| Serialized | 17,035 → 16,515 | 16,943 → 16,021 | 17,008 → 16,394 |
| Required checks | 7 → 8 of 8 | 7 → 7 of 7 | 6 → 6 of 6 |
| Withheld markers | 1 → 0 | 2 → 0 | 1 → 0 |

Across all three, 50,986 → 48,930 units (4.03% less). Each serialized request gained 62 units over the first release to carry the public labels. Other GM blocks and the classifier breakdown match the [original measurements](scene-evidence-2026-12-27.md#paired-measurements). The serialized NanoGPT classifier fell from 22,718 to 12,475 units (45.09% less). Each case separately asserted the ancestry, culture and role. Zero duplicate mutations, unexpected holders or withheld markers in these fixtures. Four offline runs, two by the independent reviewer, matched after normalizing CRLF to LF. SHA-256 `25bf7673b72ef6b57e8aad494689a5ca9fcc916a594f0a8e1b508944618e272e`.

## Checks and rollout

| Command or check | Result |
| --- | --- |
| `npm.cmd run check` | Svelte diagnostics found zero errors and zero warnings. |
| `npm.cmd test -- --exclude '**/*.local.test.ts' --exclude '**/*.live.test.ts' --exclude '**/*.integration.test.ts' --maxWorkers=4` | 4,757 passed, 95 skipped, zero failed in 125.86 seconds. The three named file groups were excluded. |
| `node scripts/eval-scene.mjs --fixture jade-cup` | Offline comparison above. Intercepted before dispatch. |
| `npm.cmd run build` | Staged build succeeded. All 1,265 input files matched the checkout before and after activation. |
| `npm.cmd run eval:scene:db -- --built --replay-omission` | Isolated PostgreSQL and compiled HTTP server. Pre-upgrade save loaded with switch off, migration applied once, repeat applied zero. Checked save and reload, cross-story rejection, private fields, stale revisions, no added people on import, renamed race, bloodline, both cultures and a matching custom in the final GM request. Exercised fallback, rollback, competing completions, rewrite and retry without a second HP loss. |
| Browser checks | At 1,440 × 900, 390 × 844 and 320 × 640, exercised creation, example import, preset selection, editing and saved labels. Removing a middle influence preserved the remaining roles. A second tab's outdated Lengii draft could not overwrite High Valyrian. The draft remained visible. The narrow heading was corrected and checked again. |
| Live PC | The server switched after a verified dump and an idle-turn check. Startup took 2.072 seconds. PID file and status matched process 33408. The direct Lore link opened the user's campaign without edits. |

### One real turn in Disposable test game

Using the live browser, created Riverfolk, created Ferry households with a note on bread and supper, assigned it as a household culture to Nera and left bloodline empty. Reload showed **Riverfolk · Ferry households (household)** on her sheet. The three saves advanced revision 5 to 8 without changing the turn or calling a model.

The player asked only whether Nera's household had a custom for sharing bread at supper. The note reserved the heel for the last ferryman and suggested offering the first slice to a guest. Nera described both, then said she kept the guest custom at the inn and left the ferryman custom at home. The GM added details about the shelf and the river. Those details were its improvisation. This single example demonstrates how a custom can influence play while leaving room for a personal exception.

The engine selected Nera as addressed at prior revision 8 with a 463-character card and zero relationship paths. The completed run saved one action and one narration at positions 4 and 5, applied both stages, and finished at turn 3, revision 9. No warnings. All 23 disposable background jobs had completed on their first attempt at inspection. The other game remained at four turns, revision four and eight entries, with no scene library writes.

| Live operation | Provider | Input tokens | Output tokens | Duration |
| --- | --- | ---: | ---: | ---: |
| Scene floor | NanoGPT JEV 1.13 | 1,147 | 148 | 456 ms |
| Scene floor | NanoGPT JEV 1.13 | 714 | 84 | 472 ms |
| GM | OpenRouter GLM 5.2 | 3,422 | 488 | 7,529 ms |

OpenRouter reported $0.0022201938 for this GM reply. The two JEV receipts did not report costs. No classifier fallback was needed in this turn. The PC's configured model assignments were left in place.

## Files and recovery

The [first report](scene-evidence-2026-12-27.md#changed-files) lists the initial engine work. These are the owners of this follow-up.

| Area | Files |
| --- | --- |
| Lore and navigation | `src/lib/components/database/{WorldExplorer.svelte,WorldExplorer.lifecycle.test.ts,HeritageWorkspace.svelte,HeritageDefinitionEditor.svelte,HeritageImport.svelte,heritageEditor.ts,heritageEditor.test.ts}`, `src/lib/stores/{app.svelte.ts,appNavigation.test.ts}` |
| Shared engine | `src/lib/contracts/heritage.ts`, `src/lib/server/engine/command.ts`, `src/routes/api/engine/command/{+server.ts,heritage.test.ts}`, `src/lib/server/scene/{commands.ts,heritage.ts,heritageXml.ts,heritage.test.ts,profileXml.ts,projection.ts,projection.test.ts}` |
| Evaluation and docs | `scripts/eval-scene-built.mjs`, `src/lib/server/evals/{sceneDatabase.ts,sceneEvidence.ts}`, `ARCHITECTURE.md`, `docs/README.md`, `docs/guides/scene-evidence.md` and this report |

The running artifact is `22db0664dee36b770c9ca9ca87b5b4dffaef810845d79ba488b7495b12bb6594`. Source SHA-256 is `7705bf8267cd7868aa1b7d6adabbb70aa1bd62e54bf3cbb3beabc56681ad7c26`. Migration [0071](../../drizzle/0071_scene_evidence.sql) was already present. The editor needs no further migration. The pre-switch PostgreSQL dump in `data/backups/` ending in `-pre-lore-20261228003424.dump` decoded fully, with 388,475 bytes and 582 entries. SHA-256 `f560e042717e347d9ea00e80701af65eae45dedb5ff91dfc22412f12c00484ec`.

For a feature rollback, follow the [switch and restart instructions](../guides/scene-evidence.md#enable-and-roll-back). For an editor-only binary rollback, finish active turns and jobs, retain the current build and restore `data/backups/build-before-lore-20261228003652` as the build folder. Restart with the same configuration and verify status and a disposable turn. An application rollback preserves committed edits. A database restore could discard later play.

Public, undated assignments are editable here. Private or dated fields, personal exceptions, faith details and historical proofs remain on the advanced review path. No old relationships were promoted automatically. A remote device over Tailscale was not exercised. Local browser and simulated forwarding checks passed. Model replies can still invent details, miss context or omit an update.
