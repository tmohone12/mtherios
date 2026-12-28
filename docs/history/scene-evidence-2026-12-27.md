# Scene evidence release and Jade Cup replay

27 December 2026 · Windows PC · `master` at `59109052968c08bc337d69056d7b38d2b34ee780` plus the working tree. All examples below are synthetic. See the [operator and author guide](../guides/scene-evidence.md) and [architecture](../../ARCHITECTURE.md#scene-evidence).

## Scope and evidence

The first slice was a single feast at position 709. The source captures were unavailable here. The [supplied example library](../../evals/scene/Character-Definitions.xml) and [synthetic scene](../../src/lib/server/evals/jadeCup.ts) supply the identities, events and utterances. The old and new selectors see the same inputs for each pair. The synthetic roster deliberately contains the two similar halls, off-topic people and a named person beyond the old shortlist. Its size differs from the 26,165-character roster in the brief.

Before changing the engine, a read-only trace of an existing PC game found a 1,449-character narration at position 7 with three GM-led operations. Nearby API records showed `turn.pi.investigation` on Gemini 4 Argon at 23,916 prompt characters and 5,699 input tokens. Two `turn.scene_floor` records on JEV had 11,937 and 4,734 characters and 3,388 and 1,600 input tokens. No saved full request snapshot linked those calls to the same turn revision. They establish the routes in use. The measured comparison below uses reconstructed requests. No private text or credentials appear in these fixtures.

## Trace and ownership

Paths in this section are under [src/lib/server](../../src/lib/server) unless otherwise indicated.

| Stage | Owner and decision |
| --- | --- |
| Entry and retries | `src/routes/api/engine/command/+server.ts` → `engine/command.ts` → `engine/agentRuns.ts` → `turn/orchestrator.ts` (`processTurn`). The command and turn IDs serve different retry boundaries. The coordinator saves finalized action and narration before validating changes. |
| View before narration | `turn/context.ts` loads the game. `turn/turnContext.ts` calls `scene/snapshot.ts` (`loadSceneFrame`) for a consistent read. `scene/selection.ts` and `scene/projection.ts` select speakers, POV, location, relevant paths and evidence. `turn/continuityWindow.ts`, `turn/promptPacket.ts`, `turn/turnPromptCache.ts` and `turn/gmLed.ts` assemble the dialogue, source priorities, late instructions and GM update contract. The Pi path in `engine/agentRuns.ts` also scopes tool reads and continuations. |
| Decisions and recall | `turn/turnDecisions.ts`, `turn/sceneFloor.ts` and `turn/jev.ts` retain floor and advisory decisions. `scene/actorTools.ts` limits observations and JEV vocabulary by holder. `memory/ranking.ts`, `turn/turnContext.ts` and `engine/canonicalSearch.ts` handle retrieval and indexing. `scene/history.ts` and `scene/projection.ts` require source verification for scoped recall. A stale actor, time, branch or revision invalidates access. |
| Imports and identity | `memory/canonical.ts` (`importIndexedDbBundle`), `db/worldDatabaseImport.ts` and `memory/locationLore.ts` own existing imports and location lore. `memory/entityResolver.ts` and `scene/snapshot.ts` use campaign IDs and aliases. The independent, author-reviewed library goes through `scene/commands.ts`, `scene/profileXml.ts` and `scene/profiles.ts`. A normal lore import cannot grant ancestry or power. |
| Extraction | `turn/turnClassifier.ts`, `turn/classifierDecisions.ts`, `turn/classifierExtraction.ts` and `turn/extractionInputs.ts` use finalized prose and the pre-turn registry. `scene/classifier.ts` trims inputs. `scene/contract.ts` builds the field list and validates examples against `src/lib/services/ai/tools/schemas.ts`. The envelope stays `{update,dueEventFeedback}`. An accepted GM update bypasses the fallback extractor. |
| Commit and repair | `turn/turnPersistence.ts` saves the selected prior and source pair. `scene/operation.ts` checks that pair, positions, revision and exact text digest under lock. `scene/integrity*.ts` checks evidence and current state, then `turn/patchValidator.ts` (`applyValidatedTurnUpdate`) commits validated deltas. `turn/gameplayEffects.ts` owns item, condition and resource effects. `src/lib/contracts/agreements.ts` and the agreement reducer own terms, parties and lifecycle. `events/timeline.ts`, `scene/due.ts` and `events/dueEventFeedback.ts` own scheduling, eligibility and realization. Synchronous feedback and changes share a transaction. |
| Recovery | `jobs/outbox.ts`, `jobs/processor.ts`, `turn/turnUndo.ts` and `memory/entryTraces.ts` handle queued work, correction and rewrite. PostgreSQL holds canonical state, accepted history, evidence, receipts and reviewed annotations. The transcript establishes what was narrated. Beliefs may be false. The derived graph, search indexes, vault, browser copy and prompt cache are rebuildable views. |

## Mapping decisions

- **Definitions.** The parser rejects unsupported markup, entities, fields, cycles, duplicate IDs and broken references. A content hash caches a validated definition build. The server binds approved, exact campaign IDs at a checked revision. Original XML survives. Examples cannot be saved. A failed replacement leaves the previous build usable. Omitted lists are preserved and an empty list clears the list.
- **People.** Presets yield independent ancestry and bloodline references. Language, house, office, individual ability, public rite and private faith stay separate. Cues merge by effective definition and cue ID with provenance. A holder can suppress a cue or have a personal override. A focal card gets at most two applicable cues. Changed clothing can supersede old appearance prose. Description alone cannot supply an item. Equal-authority contradictions remain unresolved.
- **Links.** `scene/graphRecords.ts` checks the original entry, exact range, type, endpoints, audience and time. `scene/graph.ts` builds adjacency in both directions. Named rules include parent/child, symmetric siblings and spouses, and a spouse's sibling. The third hop is limited to institutional questions. This view never writes feelings, facts or kinship to the campaign. Directed claims retain their holders. An unverified old relationship stays available for review.
- **Disclosure.** An exact action target can receive a card even without speech. A discussed third party, an unknown object or a speaker in reported speech does not inherit the exchange. A likely typo can receive limited context without becoming a saved alias. Searches and tool calls use scoped source handles. Historical chapter text needs a matching accessible source passage. Public status, kinship and proximity do not establish personal receipt.
- **Mutation.** The full registry remains in code. The extractor receives named participants, relevant prior values, objects, selected clauses and due IDs. A quote must occur in the final narration. A question supports the asking, never the premise. The reducer checks the resolved identity and holder, normalized claim, modality and scope. A new certainty or correction can be meaningful. Ambiguity goes to review. A duplicate or stale operation cannot consume a second gameplay effect.

### One inspected path

At position 707, `aureon` → spouse `aruaria` by event `cup` in `feast_707[0,35)` → sibling `mhea` by relationship `sisters` in `feast_703[0,29)`. The authorized result is sister-in-law. It is absent at 706 and disappears on loss of either proof. Closing the marriage preserves the historical query. The separate fire promise `fire@705` remains pending. The land-consort terms do not create a second wife.

The institutional test distinguishes beneficiary and parties. It checks a House Zaldaerys ship at Turrani within the truce, a clerk without receipt, and a changed or revoked instrument. The port terms are a test clause. No Great Seal text from a live campaign was supplied for approval.

## Paired measurements

The offline unit is a UTF-16 code unit (`String.length`). Each cell gives the old and new sizes. Totals measure the serialized body, including framing, escapes and tools. Named blocks exclude the JSON wrapper. Provider token counts below apply to whole live requests. The benchmark does not infer per-block tokens from character counts.

| GM input | Private wedding | Public challenge | Quiet follow-up |
| --- | ---: | ---: | ---: |
| Rules | 3,398 → 4,083 | 3,398 → 4,083 | 3,398 → 4,083 |
| Update instructions | 4,543 → 4,668 | 4,543 → 4,668 | 4,543 → 4,668 |
| History | 266 → 266 | 266 → 266 | 266 → 266 |
| Dialogue | 606 → 606 | 606 → 522 | 606 → 606 |
| Scene | 2,098 → 1,372 | 1,980 → 999 | 2,098 → 1,278 |
| Action and reminder | 726 → 726 | 755 → 755 | 699 → 699 |
| Tool declarations | 4,722 → 4,069 | 4,722 → 4,069 | 4,722 → 4,069 |
| **Serialized** | **17,035 → 16,453** | **16,943 → 15,959** | **17,008 → 16,332** |
| Required facts found | 7 → 8 of 8 | 7 → 7 of 7 | 6 → 6 of 6 |
| Withheld markers found | 1 → 0 | 2 → 0 | 1 → 0 |

The withheld list includes distractors, wardrobe, obsolete goals and the other speaker's private material. These counts do not imply that every old hit revealed a secret. The final synthetic checks found zero unexpected knowledge holders, zero restricted markers and zero duplicate mutations. They cannot guarantee every possible model response or arbitrary user-authored secret.

| Extractor input for the same disclosure | Old | New |
| --- | ---: | ---: |
| People | 1,733 | 764 |
| Agreements | 3,387 | 0 |
| Locations | 1,990 | 64 |
| Faction list | 1,523 | 0 |
| Gameplay | 660 | 660 |
| Due candidates | 500 | 281 |
| Entire prompt including contract | 21,017 | 11,866 |
| NanoGPT JSON object, serialized | 22,718 | 12,475 |
| OpenAI strict JSON schema, serialized | 48,611 | 37,317 |

The old selector supplied up to 12 people, 18 agreements, 30 factions and 30 locations. The new one includes the five relevant identities and the Leng Ma hall, with no unrelated agreements or faction names. It retains the Asshai candidate. A prior `present` flag reports the stored state. It cannot prove who heard the latest speech. The counts for strict schema and JSON object come from intercepting requests before dispatch. Neither extraction measurement spent model credits.

### Live GM comparison

The six calls used the saved NanoGPT `z-ai/glm-5.3-flash` profile for these synthetic prompts only, with temperature 0.3, maximum 1,600 output tokens, reasoning effort off and retries zero. The default offline capture uses different generation limits. All six replies finished with `stop`. Each sample made one GM dispatch, zero tool lookups and zero JEV calls. These isolated comparisons did not commit a turn or run a live extractor. NanoGPT returned zero for `providerCostUsd` and no estimated charge. Billing was not independently reconciled. A final offline checksum comparison matched all six stored request hashes against the release inputs and sampling settings. It dispatched no further paid requests.

| Prompt | Input tokens | Output tokens | Review |
| --- | ---: | ---: | --- |
| Private wedding | 4,041 → 3,870 | 305 → 268 | Both gave Aruaria room to hesitate. The old answer materialized an unconfirmed dirk. The new one distinguished public witnesses from the private rite and left fulfillment open. It echoed her voice cue, invented a bandage and plural sisters, and omitted the GM update block. |
| Public challenge | 4,018 → 3,741 | 362 → 262 | The old answer lost how Mhea heard the disclosure and repeated the dirk. The new one pressed the palace risk while treating Aureon as one possibility. It did not establish spying. |
| Quiet follow-up | 4,035 → 3,844 | 230 → 252 | Previously both women spoke and the reply implied sacrifice. Now Aruaria asks about the eye while Mhea only reacts. Aruaria still reads lack of choice into the player's answer. This is a character inference, without proof. |
| **Total** | **12,094 → 11,455** | **897 → 782** | **639 fewer input tokens, 5.28%** |

All three exchanges allowed a player response and avoided a mandatory new crisis. One sample per side tests plausibility, without statistical claims. The private omission matters. Replaying that exact reply through the full engine with a local scripted provider exercised the existing classifier fallback. The normal GM-led path made one call. The missing-block case made one GM and one extraction call. Retrying either made zero additional calls. A deliberately invalid extraction required one repair using the original prior and narration. HP fell from seven to six once.

### Redacted packet excerpts

These are trimmed from the final serialized requests. The repeated instructions, other messages, tool schemas and provider fields are omitted here. `npm run eval:scene -- --fixture jade-cup --packets` writes the full synthetic bodies to `.codex-run/scene/jade-cup-gm.json` and `.codex-run/scene/jade-cup-classifier.json`.

**GM, private question** · tools available include `search`, `read`, `recall`, `gmRollDice`, `askPlayerToRoll`, `askUserQuestion` and `askJev`.

```text
Play the person in front of the player from their own experience, wants and obligations. A custom can be followed, bent or rejected.
…
Now · Turn 356 · Evening · Hall of Ten Thousand Tigers, Leng Ma
…
Only Aruaria · addressed
Aruaria [aruaria@20]
Role Princess
Now Crimson gown
Voice Low, precise, lets a silence stand.
Wants Understand what the injury cost.
Open [feast_709] Was it through a candle, or did it reach your eye directly?
Aruaria (agreement): Aureon and Aruaria promised a second wedding rite on Marahai. [fire@705]
Aureon is Aruaria’s spouse: Aureon married Aruaria by jade cup. [cup@707]
Mhea is Aruaria’s sibling: Mhea and Aruaria are sisters. [sisters@703]
Optional [culture.leng_court/wedding ← culture.leng_court] At court, who witnessed the jade cup may matter to a dispute over recognition.
```

**Classifier, captured prior**

```text
Return one JSON object with update and dueEventFeedback. Compare final narration with pre-turn facts. Only quote exact final prose. Notes guide attention. Record speech separately from its truth. A question leaves its premise open.
…
People before this turn (revision 33). Reuse exact IDs. A mention does not imply presence. Never restate a prior fact.
…
{"entityId":"aruaria","name":"Aruaria","status":"active","present":true,"currentLocation":"hall_ma","presentation":"Crimson gown","knownFacts":["two glass candles work"]}
{"entityId":"mhea","name":"Mhea","status":"active","present":true,"currentLocation":"hall_ma","knownFacts":["two glass candles work"]}
…
{"id":"event_timeline_3410774d583669cdb19b2e44a14479d5","title":"Voyage to Asshai","body":"Leave for Asshai when the ship is ready."}
…
Aureon tells Aruaria and Mhea that two glass candles work. Khiara IV notices Aruaria turn. Vaeraerion guards the stairs. Mhea asks, “Have you been watching Leng Ma?”
```

The unchanged prior produced zero update operations. The separate clean-prior replay produced one supported event with the two named listeners. No additional listener, spying, candle origin, new item, automatic affinity or departure was established.

```json
{"update":{},"dueEventFeedback":[{"id":"event_timeline_3410774d583669cdb19b2e44a14479d5","outcome":"deferred","evidenceSpan":""}]}
```

## Verification and fixes

Commands ran from the repository on Windows, using the installed dependencies. The release build ran from a staged copy under `.codex-run/scene/candidate` so the old build remained available while compiling. The staged copy used the same dependency folder as the checkout. A separate fingerprint check covered all 1,255 build inputs in the original checkout, verified the compiled folder and compared the live artifact after restart.

| Command | Result |
| --- | --- |
| `node scripts/eval-scene.mjs --fixture jade-cup --packets` | The last three full outputs matched byte for byte. The SHA-256 of the last output was `622031a076922d3e4d67eb129127f2f6e85d67ebc3d4530d4aa8856f9b2def62`. Each run also repeated the state, graph, GM and classifier comparisons internally. |
| `node scripts/eval-scene.mjs --fixture jade-cup --live` | Six approved GM requests, as measured above. The request hook compared the exact messages and tools with the offline fixture before dispatch. |
| `npm.cmd test -- src/lib/server/scene/selection.test.ts src/lib/server/scene/projection.test.ts src/lib/server/turn/turnBoundary.test.ts src/lib/server/scene/actorTools.test.ts src/lib/server/engine/agentRuns.pi.test.ts --maxWorkers=4` | 233 passed, including direct actions, coordinated recipients and negated requests. |
| `npm.cmd test -- --exclude '**/*.local.test.ts' --exclude '**/*.live.test.ts' --exclude '**/*.integration.test.ts' --maxWorkers=4` | 4,710 passed, 95 skipped, zero failed in 121.75 seconds. The three file classes shown were excluded from this run. Separate database and live tests are reported here. |
| `npm.cmd run test:runtime` and `npm.cmd run check` | 22 runtime tests passed. Svelte and TypeScript reported zero errors and zero warnings. The runtime suite needed permission for its temporary Windows link test. |
| `node scripts/eval-continuity.mjs` | In the local long-campaign fixture, estimated classic input was 19,439 tokens. Compact input fell from 6,227 to 5,616. Crowded council stayed at 7,372 compact and 59,753 classic. These are engine estimates. |
| `npm.cmd run build` | SvelteKit and the Node adapter completed. Vite warned about existing mixed static and dynamic imports. The compiled HTTP test then exercised the emitted code. |
| `node scripts/eval-scene-db.mjs --replay-omission --built` | A temporary PostgreSQL 16 container ran 69 preceding migrations, loaded a pre-upgrade save with the flag off, applied 0071 once and skipped it on repeat. A scripted loopback provider tested both flag settings, omission and repair. An actual HTTP turn on the compiled server saved the pre-turn card, applied one point of damage and returned exactly the same result on resubmission under a fresh command ID. The temporary container stopped. |
| `npm.cmd run eval:scene:db -- --built` | Repeated the compiled checks with the default scripted omission, independent of the local GLM reply. Both the captured and default scenarios passed against the final artifact. |
| `npm.cmd run backend:migrate` twice | Only `0071_scene_evidence.sql` applied on the PC. The second pass applied nothing. The ledger has 70 migrations. |

**Independent replay.** A separate Codex reviewer ran 590 tracked tests across 17 files plus 17 additional offline probes. The probes intercepted 28 requests. Two independent evaluator outputs matched. The reviewer also tested saved sources, actor changes, viewpoint changes, stale lookups and interrupted turns. Those counts overlap the broad suite and are not added to its total. The reviewer used simulated rows and model responses. The separate PostgreSQL runs exercised real transactions.

**Failures found before rollout.**

- The original checkout reproduced three existing failures in the continuity and canonical search tests. A profile of the 501-record mocked indexing case showed 504 runtime configuration loads using roughly 7.1 of 7.3 seconds. Loading the collection and address once per operation reduced the uninstrumented isolated case from about 12.5 seconds to 74 ms. This measures a mocked workload. Live indexing throughput was not benchmarked.
- Directed questions now reserve recall space within the default dialogue budget while preserving short exchanges. A positive warehouse test previously kept the actor at North Quay. It now checks the rejection and moves the actor to the warehouse for the positive case. The Windows source allowlist uses native path joining.
- An older test looked for a particular one-line callback. It now checks that persistence precedes immediate extraction, that the validation timer follows extraction and that the earliest reducer call follows the timer. Database tests separately confirmed that an injected failure rolls back both a change and its receipt.
- One OpenRouter tier test twice exceeded five seconds under load. A timed reproduction spent 4,562 ms loading the coordinator and 2 ms in the assertions and stubbed transport. The test now imports its two functions directly from `turnPromptCache.ts`, which also supplies the coordinator exports. The original request assertions and timeout are unchanged. All 24 provider-tier tests passed, including the affected test at 2 ms. This change isolates setup cost and makes no claim of faster network responses.
- Replays found gaps around private parent entries, older chapter sources, stale actor scopes, mismatched branches and continuation state. The final probes reject these sources before ranking and recheck reads. A concurrent duplicate did not double-apply damage. A nine-HP character lost two points once, a subsequent independent injury survived the duplicate, and rewriting the turn restored nine HP. Deferred work rejected changed input, the wrong story and an intervening author revision.
- The first compiled HTTP test sent an action to steady Aruaria. Despite a successful response and saved update, the GM had received no Aruaria card. A separate serialized request reproduced it. The direct-action selector now recognizes her, rejects reported or negated actions, and avoids falling back to another speaker when the target is unknown or sealed. The final compiled test checks the request body as well as the persisted card, HP and retry receipt.

- The reviewer isolated a regression by running identical actions with and without the new contact matcher. In “I steady myself and ask Mhea about Aruaria”, the first verb swallowed the request. Eleven new assertions failed on object boundaries, joint recipients and negated speech. The fix handles coordinated verbs within the player's action and prioritizes the spoken addressee. An explicit new subject in “but I ask” or “instead I ask” starts a new clause. Watching a third party or instructing them to ask somebody else does not put that other person on the floor. The reviewer independently checked 40 routing cases after the coordinated-action fix. The follow-up tests checked the contrast clauses on the released source.

## Local release

The PC runs `node server.js` on [the configured local address](http://127.0.0.1:5174). The previous PID was 37520. The first restart produced PID 15400 in 4.57 seconds. The final routing correction took 2.05 seconds to switch and runs as PID 20308. No queued or running turn was present at the switch. The home page, database health, Qdrant health and runtime identity all passed after launch.

| Item | Verified value |
| --- | --- |
| **Final source SHA-256** | `8198cb0d97300b41a23786b80f8cd1ba13782c9a49748e2f296e8762adb0c8f7` |
| **Final running artifact SHA-256** | `54138e90a770ec526fbe96c9d7dc50c6008913d5c9e37a79e2e8d1cda2c6b04f` |
| First deployed source SHA-256 | `14a2bfc15f6d3b5e7e5a043056b5353855b78262f146f634f76df0a6b7e66698` |
| First deployed artifact SHA-256 | `98ed1508b66528f3b90f57e32032cdff360734414883999dc8b957a1f21ea720` |
| Previous artifact | `e8c0ca50bdaf5124b7740ec3a4723e450bc0cd8ea11933448ea42ad742b4413b` |
| Previous build | `data/backups/build-pre-0071-20261227232439` |
| Pre-migration backup | `data/backups/mythengine-pre-0071-20261227231748.dump`, 353,080 bytes, 571 table-of-contents entries |
| Backup SHA-256 | `b1deece524f1221dc14124b6fcd30700a0e92899bf0015731699a1b90f3e34ac` |
| Switch | `MYTHENGINE_SCENE_EVIDENCE=1` in ignored `.env.local` |

The local helpers in `.codex-run/scene` ran `node backup-local.mjs`, `node verify.mjs`, `powershell.exe -NoProfile -ExecutionPolicy Bypass -File deploy-local.ps1` first without and then with `-Apply`, `node smoke-local.mjs turn`, `node smoke-local.mjs commands` and `node verify.mjs deployed`. These names are relative to the helper directory. The working directory was the project root. They are machine-specific evidence, separate from the reusable project scripts. The backup streamed a custom `pg_dump` to a fresh file, checked the inventory with `pg_restore --list` and decoded the full archive with `pg_restore --file=/dev/null`. No dump was restored over the PC database.

`node .codex-run/scene/rehearse-restore.mjs` subsequently restored the full pre-migration dump with `pg_restore --single-transaction --exit-on-error` into a separate PostgreSQL 16 instance. It used temporary memory-backed storage, disabled Docker networking and mounted no host data. It recovered both stories, eight entries, four turns, 69 migrations through 0070 and three model role assignments. No entry lacked its parent story. The temporary instance stopped and was removed.

The documented disposable ID was absent. The PC had one exact title match for “Disposable test game”. The first smoke test required that ID, title, turn zero, revision one, the intended build and the user-selected OpenRouter GM. It submitted one `turn.submit` via `node scripts/app-engine.mjs command --url http://127.0.0.1:5174 --story <disposable-id> --command turn.submit --args-file .codex-run/scene/disposable.json --json` with economy mode enabled and synchronous extraction requested. It recorded a completed run, one action and one linked narration, both receipt flags true, no warnings and no duplicate entry. This empty game had no NPC cards. The separate compiled feast proved actor-card delivery.

| OpenRouter GLM 5.2 operation | Input | Output | Duration | Reported USD |
| --- | ---: | ---: | ---: | ---: |
| GM `turn.pi.investigation` | 2,308 | 397 | 16.067 s | 0.0015941772 |
| Existing background `plot-gardener` | 534 | 514 | 2.497 s | 0.0015592104 |
| **Total** | **2,842** | **911** | | **0.0031533876** |

The background call belongs to the existing `factions/workflow.ts` thread forecaster. It ran after the GM completed. All nine disposable-game jobs completed on their first attempt. The user's GM, classifier and decision assignments remained OpenRouter GLM 5.2, NanoGPT GLM 5.3 Flash and NanoGPT JEV 1.13. The other game retained four turns, eight entries, revision four and zero scene packets.

Live `scene.profiles.validate` read the original XML hash, ten definitions and four examples. The public preview withheld the envoy's private witness cue. The holder preview included it. `scene.characters.audit` returned zero issues for the initially empty disposable roster. `scene.graph.rebuild` returned the same result twice at revision three. `scene.context.explain` was verified against the named actor in the isolated database. No example or binding was installed in any real campaign.

A browser opened the local URL and loaded the workspace and saved settings with zero console errors. The app selected the existing story automatically. A read-only `scene.characters.audit` with `{"dryRun":true}` found zero review issues across that game's three characters. Before and after the audit, its revision, turn, entry, scene-library, packet and API call counts were identical. This audit covers the stored records. It does not approve new mappings.

### Coordinated-action follow-up

The disposable game initially had no characters. After a second verified backup, `node .codex-run/scene/smoke-named.mjs seed` created one test character, Nera, in its current common room through `entity.create`. She is serving supper and setting out wooden bowls. This supplied a named recipient for a second end-to-end check without importing any example XML. The backup in `data/backups/` ends in `-pre-named-20261227233315.dump`. The corrected build passed the same isolated HTTP and PostgreSQL checks. No additional migration was needed.

`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .codex-run/scene/deploy-followup.ps1` checked the idle server, source fingerprint and migration. Repeating with `-Apply` retained the first release in `data/backups/build-before-contact-fix-20261227234236` and started the corrected build. `node .codex-run/scene/smoke-named.mjs turn` then submitted “I steady myself and ask Nera how much a bowl of soup costs.” The GM used her current action, gave prices for broth and bread, and left the purchase to the player. There were no warnings. The saved packet and `scene.context.explain` agreed on her exact ID, the sole card, reason `addressed`, 134 UTF-16 units and prior revision four. No proof paths were expected for a new character without prior relationships. The game advanced to turn two and revision five. Both linked entries and both operation receipts were present.

| Second disposable turn | Input | Output | Duration | Reported USD |
| --- | ---: | ---: | ---: | ---: |
| NanoGPT JEV floor | 706 | 85 | 0.492 s | Unavailable |
| NanoGPT JEV floor | 1,139 | 148 | 0.530 s | Unavailable |
| OpenRouter GM | 3,160 | 214 | 4.657 s | 0.0017128584 |

The automatic floor and the optional GM tool `askJev` are separate. The named turn used the existing two parallel floor requests and no `askJev` call. An offline paired check of this same action with `npm.cmd test -- --config .codex-run/scene/floor-config.ts --maxWorkers=1 --reporter=verbose` recorded the same recipient, manner, addressee, floor and stance questions with the feature off and on. Both paths made two decision requests with automatic reactions enabled and zero with them disabled. The older path attempted one semantic character search. The scoped path used the selected actor with zero such searches. Both tests passed with a mocked transport and no external access.

Across both PC turns and background work the logs contained five successful dispatches, 7,847 input tokens and 1,358 output tokens. OpenRouter reported **$0.004866246** in total. Neither JEV receipt gave a price or estimate. These missing amounts are unknown. All 17 disposable jobs, including indexing after the character addition, completed on their first attempt. The other campaign still had four turns, eight entries and revision four. A fresh browser tab reloaded the final workspace with Library and Settings visible and no console errors. The PID file, running process and final artifact matched after the reload.

## Review and rollback

- The author must explicitly approve the real campaign's XML, character IDs, audiences, exact links and treaty clauses. The supplied file stays in example mode. Use the [dry-run and review steps](../guides/scene-evidence.md#review-before-importing) before saving a production library. No automatic campaign rewrite was performed.
- Matching is conservative. Unsupported paraphrases, uncertain aliases, equally authoritative contradictions, older untyped relationships, ambiguous audiences, unattested rites and stale goals require review. Source text without verified access stays out of recall. The graph can resolve earlier positions in a supported interval. Reconstructing a different database revision requires its saved records in an isolated workspace.
- Generated dialogue can still invent a detail, echo a cue, misinterpret a speaker or omit an update. The tests cover the named evidence boundaries, fallback, retries and repair. They cannot certify every future GM output. No complete user campaign was played for comparison.
- For a quick rollback, finish active turns, set `MYTHENGINE_SCENE_EVIDENCE=0` in `.env.local`, restart the same app and verify health and a disposable turn. Allow already queued scoped work to finish under its original checks. Leave the additive tables in place. The flag does not reverse committed gameplay.
- If a binary rollback is necessary, first drain scoped jobs and preserve the new build. Stop only the verified app process. Return the saved previous folder to `build`, restart with the same data root and check the previous artifact and PID. A database restore is separate disaster recovery. Restoring the old dump would overwrite later play.

## Changed files

This list covers the working tree. Local backups, logs, credentials and generated build artifacts are excluded.

| Directory | Files |
| --- | --- |
| Repository root | `ARCHITECTURE.md`, `package.json` |
| `docs` | `README.md` |
| `docs/guides` | `scene-evidence.md` |
| `docs/history` | `scene-evidence-2026-12-27.md` |
| `drizzle` | `0071_scene_evidence.sql` |
| `evals/scene` | `Character-Definitions.xml` |
| `scripts` | `app-engine.mjs`, `eval-scene-built.mjs`, `eval-scene-db.mjs`, `eval-scene.mjs`, `runtime-config.mjs`, `runtime-config.test.mjs` |
| `src/lib/server/engine` | `agentRuns.pi.test.ts`, `agentRuns.ts`, `canonicalSearch.test.ts`, `canonicalSearch.ts`, `command.ts`, `sourceMountRetirement.test.ts` |
| `src/lib/server/evals` | `gmContinuity.ts`, `jadeCup.ts`, `sceneDatabase.ts`, `sceneEvidence.ts` |
| `src/lib/server/events` | `dueEventFeedback.test.ts`, `dueEventFeedback.ts` |
| `src/lib/server/jobs` | `outbox.ts`, `processor.ts` |
| `src/lib/server/memory` | `entityResolver.ts` |
| `src/lib/server/scene` | `actorTools.test.ts`, `actorTools.ts`, `audit.test.ts`, `audit.ts`, `classifier.ts`, `commands.ts`, `contract.test.ts`, `contract.ts`, `current.ts`, `due.test.ts`, `due.ts`, `feast.test.ts`, `graph.test.ts`, `graph.ts`, `graphRecords.ts`, `history.test.ts`, `history.ts`, `integrity.test.ts`, `integrity.ts`, `integrityChanges.test.ts`, `integrityChanges.ts`, `integrityEvidence.ts`, `integrityMechanics.ts`, `integrityStore.ts`, `operation.test.ts`, `operation.ts`, `profileXml.ts`, `profiles.test.ts`, `profiles.ts`, `projection.test.ts`, `projection.ts`, `selection.test.ts`, `selection.ts`, `snapshot.ts` |
| `src/lib/server/turn` | `classifierDecisions.ts`, `classifierExtraction.ts`, `context.ts`, `continuityWindow.test.ts`, `extractionInputs.ts`, `gameplayEffects.ts`, `gmLed.ts`, `orchestrator.ts`, `patchValidator.test.ts`, `patchValidator.ts`, `promptPacket.ts`, `providerServiceTier.test.ts`, `sceneFloor.ts`, `turnBoundary.test.ts`, `turnClassifier.ts`, `turnContext.ts`, `turnDecisions.ts`, `turnPersistence.ts`, `turnPromptCache.ts`, `turnUndo.test.ts`, `turnUndo.ts` |
| `src/routes/api/engine/command` | `+server.ts` |
