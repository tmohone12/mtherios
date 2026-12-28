# Religion, relationships and personal lore

28 December 2026 UTC · Windows PC release · follows [the original scene engine](scene-evidence-2026-12-27.md) and [the first heritage editor](lore-heritage-2026-12-28.md). The source tree was based on master at `5910905` and includes the first release at `d85aed9`.

## Using the release

Choose a story and open **Lore**. Use the left column on a desktop or **Category** on a phone. Character records link directly to the four editors. [The guide](../guides/scene-evidence.md) covers authoring and examples.

| Page | Decisions that belong here |
| --- | --- |
| Races & cultures | Keep ancestry, bloodline and each cultural influence independent. A preset fills two fields. |
| Religion | Create traditions, rites and taboos. Assign a dated public practice separately from personal belief, doubt or conversion. Unknown leaves the identity unspecified. |
| Relationships | Set a fact directly, or cite exact narration and its supporting record. Confirm direction, audience and dates. End a relationship or revoke a mistaken one. Inspect the supporting links behind an in-law. |
| Personal lore | Add a personal note, turn off an inherited note, change a private or dated background and manage languages and house traditions. Preview a draft for the public or the character at a given point in the story. |

Private records are visible to the person authoring Lore. Their visibility governs in-world use. No existing characters were assigned a faith, family or relationship automatically. The editors share the versioned library from [migration 0071](../../drizzle/0071_scene_evidence.sql). Editing and previewing do not call a model or advance the clock.

## Bugs reproduced and fixed

- A private connection could reach a shared conversation through an authored note, a cited passage or its paired action. GM selection now checks the recipients before choosing evidence and suppressing outdated goals. An individual actor decision can retain its own authorized evidence. A tentative spelling, an unidentified companion and an incidental listener do not establish private access.
- Private ancestry, bloodline and culture appeared in the holder preview but were absent from the addressed character’s GM card. The corrected card includes relevant, current details for the holder with explicit privacy labels. Group requests and the extraction prompt exclude those labels.
- Two custom relationships between the same pair could collapse into one. Their distinct author records now survive. Confirming an unchanged existing relationship leaves its original revision intact.
- An extra witness could appear as a spouse in a multi-person event, and a nonparty could appear as a treaty party. The picker and graph now check the same participants. A wedding with ambiguous participants needs review.
- An old faith record without an explicit role could overlap its equivalent after editing. The check now accounts for the effective role. Independent markers test disclosure of an observance and of a private personal note.
- On a phone, new rows and preview output could appear outside the visible panel. The panel reveals the result, focuses a new field and starts at the top when changing sections.

## Checks and measurements

| Check | Result |
| --- | --- |
| `npm test -- --exclude '**/*.local.test.ts' --exclude '**/*.live.test.ts' --exclude '**/*.integration.test.ts' --maxWorkers=4` | 4,838 passed, 95 skipped. External and opt-in suites were excluded. |
| `npm run test:runtime` | 22 passed on Windows. The sandbox denied creation of a temporary link on the first run. |
| `npm run check` | Zero errors, zero warnings. |
| Focused `npm test --` run over nine UI, gateway and preview suites including the design guard | 111 passed after the phone changes. |
| `node scripts/eval-scene.mjs --fixture jade-cup` | Three independent runs matched. Required facts reached the GM in 8/8 private, 7/7 public and 6/6 quiet cases. Zero restricted markers, unexpected recipients or duplicate changes in these fixtures. |
| `npm run build` in staging, then `npm run eval:scene:db -- --built --replay-omission` | Passed with ephemeral PostgreSQL and a loopback model stub. Tested the pre-upgrade save, flag off and on, migration rerun, conflicting writes, missing update block, rollback, repair and retry. No paid replay calls. |

For publication the [example XML](../../evals/scene/Character-Definitions.xml) uses a synthetic preview ID for Aruaria. The original input file was unchanged. The final replay matched the independent result and 106 profile, relationship, religion, heritage, personal lore and feast tests passed after the substitution.

The independent reviewer also checked seven reproduction cases and 20 additional assembled requests. Eight cross-editor edits persisted. Five conflicting or protected updates failed safely. Twelve unchanged saves produced no extra version. The normalized Jade Cup report SHA-256 was `25bf7673b72ef6b57e8aad494689a5ca9fcc916a594f0a8e1b508944618e272e`. The [paired token measurements](scene-evidence-2026-12-27.md#paired-measurements), [redacted packets](scene-evidence-2026-12-27.md#redacted-packet-excerpts) and [example evidence path](scene-evidence-2026-12-27.md#one-inspected-path) are from the earlier comparison. The same prompts were checked offline in this release.

The compiled HTTP test authored a family connection before the first message without creating a transcript. On the feast fixture the three new editors shared eight library revisions. A stale save, a cross-story edit and an incorrect quotation offset were rejected. The compiled GM received the public practice and author-supplied marriage. It excluded the ended link, private unrelated vow and suppressed custom. Repeating a completed request preserved HP, transcript, revision and receipt without a second dispatch.

Desktop and simulated phone checks covered 1440×900, 390×844 and 320×640. Two tabs changed the same practice to sunrise and sunset. The first save won. The second tab retained the draft, blocked the overwrite and reloaded the saved sunrise value. In another check a sibling plus a marriage produced an in-law visible to their common audience. Ending the marriage removed the derived connection and preserved a separate promise. The final phone check exercised the character shortcut, preview, adding a language, saving and reloading.

## Local deployment and recovery

Build artifact SHA-256 `be5c184f103d8b852bd9d77edba78d31339bb454be4156dc417c4c163f4dd36b`. Source SHA-256 `f0c4294a9faa4a9b9612d9808f6b609c3af2782b854eb570d8b79f0a79cfbeb9`. All 1,293 build inputs matched. The PC already had migration 0071. The database dump decoded successfully, with 582 archive entries. The server switch took 2.099 seconds. Health, process identity, PostgreSQL and Qdrant passed after restart.

Only the disposable game received edits. In the PC browser a shared custom and a public participation record were saved for Nera. The four editors agreed on revision 11. A question about visiting at dawn reached one addressed actor card of 562 characters. The generated reply used the silent reed cup and the return-trip flame. It also improvised family and local details, which the test does not establish as authored facts. The saved action and narration were adjacent, with both state receipts applied and zero warnings. All 29 jobs for that game finished on their first attempt. The other story’s turn, revision, entry count and number of library versions remained unchanged.

| Operation | Input tokens | Output tokens | Duration | Reported USD |
| --- | ---: | ---: | ---: | ---: |
| NanoGPT JEV scene floor | 1,144 | 148 | 456 ms | Unreported |
| NanoGPT JEV scene floor | 711 | 85 | 503 ms | Unreported |
| OpenRouter GLM 5.2 GM | 3,894 | 553 | 23,116 ms | 0.0025231338 |

The two scene-floor calls used the existing assignments. The provider did not report their price. The figures above describe one turn. The browser checks used local device emulation. No physical phone or remote Tailscale session was tested.

For rollback, follow the [feature switch and restart procedure](../guides/scene-evidence.md#enable-and-roll-back). Drain turns and jobs first. To downgrade to the previous binary, keep the switch off while older code lacks author-fact support. Retain the database and current build. The previous build is in `data/backups/build-before-author-20261228012050`, with the verified pre-switch dump ending in `-pre-author-20261228011919.dump`. Restoring a database dump would replace later play.

## Changed files

This list covers the follow-up to `d85aed9`. See the [engine file list](scene-evidence-2026-12-27.md#changed-files) and [first editor file list](lore-heritage-2026-12-28.md#files-and-recovery) for the preceding changes in the same branch.

| Directory | Files |
| --- | --- |
| Repository root | `ARCHITECTURE.md` |
| `docs` | `README.md` |
| `docs/guides` | `scene-evidence.md` |
| `scripts` | `eval-lore-editors.mjs`, `eval-scene-built.mjs` |
| `src/lib/components/database` | `HeritageDefinitionEditor.svelte`, `HeritageWorkspace.svelte`, `PersonalLoreWorkspace.svelte`, `PersonalPeriod.svelte`, `RelationshipEditor.svelte`, `RelationshipEvidence.svelte`, `RelationshipsWorkspace.svelte`, `ReligionRecord.svelte`, `ReligionWorkspace.svelte`, `WorldExplorer.gateway.test.ts`, `WorldExplorer.lifecycle.test.ts`, `WorldExplorer.svelte`, `heritageEditor.test.ts`, `heritageEditor.ts`, `loreCommand.ts`, `personalLoreEditor.ts`, `relationshipEditor.test.ts`, `relationshipEditor.ts`, `religionEditor.test.ts`, `religionEditor.ts` |
| `src/lib/contracts` | `heritage.ts`, `loreEditors.ts`, `loreRelationships.ts`, `personalLore.ts`, `religion.ts` |
| `src/lib/server/engine` | `command.ts` |
| `src/lib/server/scene` | `actorTools.ts`, `commands.ts`, `documentWriter.ts`, `graph.ts`, `graphRecords.ts`, `heritage.ts`, `heritageXml.ts`, `history.ts`, `loreRelationshipEdits.ts`, `loreRelationshipSources.ts`, `loreRelationshipView.ts`, `loreRelationships.test.ts`, `loreRelationships.ts`, `personalLore.test.ts`, `personalLore.ts`, `projection.test.ts`, `projection.ts`, `religion.test.ts`, `religion.ts`, `selection.test.ts`, `selection.ts` |
| `src/lib/stores` | `app.svelte.ts`, `appNavigation.test.ts` |
| `src/routes/api/engine/command` | `+server.ts`, `heritage.test.ts` |
| `docs/history` | `lore-editors-2026-12-28.md` |
