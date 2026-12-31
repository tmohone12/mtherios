# MythEngine specification

MythEngine (Mtherios) runs persistent tabletop campaigns. The player controls their character. The Game Master portrays the world, resolves attempts and stops at the next meaningful choice. Campaigns supply their own setting and cast.

## Run the application

For an existing installation, run `npm run app:config` and `npm run app:status` from its working directory. Verify the target, data paths and running build before making changes. Use the existing service manager. Do not start a second server.

For a new installation, use Node 22.19 or later and Docker with Compose. Copy `mythengine.config.example.json` to `mythengine.config.json` and `.env.example` to `.env` only if the destination files do not exist. Configure providers locally. Never print or commit credentials.

```sh
npm ci
npm run backend:up
npm run backend:migrate
npm run build
npm start
```

Use `npm run app:dev` for development on an isolated database. On Windows, `Start.bat` runs the local launcher. For hosted libraries, use separate [Compose projects](deploy/vps/compose.yaml) and persistent volumes per owner.

## System boundaries

- The browser, CLI and MCP client use the same [engine commands](src/lib/server/engine/command.ts). Inspect commands with `npm run app:engine -- --help`. Validate writes on the server against the intended story and revision.
- [PostgreSQL](src/lib/server/db/schema.ts) owns transactions, the world clock, permissions and canonical state. The transcript is evidence. Each story has a persistent, linked Markdown vault for narrative knowledge. Back up the database, assets and vault together: a wiki alone cannot restore a campaign.
- Preview [world imports](src/lib/contracts/worldSeed.ts) before applying them. Import as a new story when testing. Importing a snapshot must not advance the clock. Preserve source IDs, visibility and links. Omitted fields stay unchanged; an explicit empty list clears the list.
- Keep established facts, NPC beliefs, plans, player intent and out-of-character instructions distinct. A model proposal is not canon until validated and committed. Never replay a committed turn to repair a failed background job.

## Turn contract

1. [Load context](src/lib/server/turn/turnContext.ts) for the current story, branch, clock, location and viewpoint. Exclude withdrawn and inaccessible evidence before ranking. Current state outranks historical summaries.
2. With `MYTHENGINE_SCENE_EVIDENCE=1`, [project the scene](src/lib/server/scene/projection.ts) from visible records and reviewed XML bindings. Resolve named participants first. For indirect references, [Decisions](src/lib/server/scene/routeScene.ts) can narrow candidates from recent same-scene narration. A location change or time skip breaks continuity. A model choice grants no additional access. If routing fails, retain eligible local candidates.
3. [Assemble the prompt](src/lib/server/turn/promptPacket.ts) with stable instructions, campaign reference and public player identity before changing dialogue and scene evidence. Keep current presentation, private knowledge and topical cultural cues out of the stable identity. Select characters independently of speaking turns. Never infer beliefs or loyalty from ancestry.
4. Primary gameplay is GM-led. The final passage and its hidden `update_world` object come from the same run. Use `{}` for no changes. Never dispatch a separate Classifier or enqueue an extraction job. Keep out-of-character and parallel viewpoint requests separate. `/pov Name: direction` reopens a named thread; `/pov Continue` resumes the latest eligible cutaway, not a fresh GM choice. Saved action/narration pairs supply continuity without creating a character or granting private knowledge. Reject a changed heading before saving a continuation. Validate generated changes before applying them. Inspect Turn Details for selected, partial and sent records. [Context receipts](src/lib/server/turn/promptReceipt.ts) and provider cache usage answer different questions: what reached the request, and how many tokens the provider reused.

## Linked campaign memory

Open the story vault in Obsidian and start at `index.md` or `curated/atlas.md`. Follow links to topic histories, individual developments and their evidence. A link is not a grant of knowledge. Keep GM-only synthesis out of player and actor views. Reviewed XML bindings supply authored identity when present; never invent one for an unbound entity. [Character Markdown](src/lib/server/wiki/characterProjection.ts) is a derived brief, not another character record. GM requests have a 40,000 estimated input-token ceiling including tool definitions, checked after serialization. Reserve reply space separately and respect smaller model windows and lower deployment limits. Rank curated notes using the player action and scene, follow relevant links and backlinks, and prefer distinct evidence over duplicate sources. At 40k allow up to 8,000 wiki characters for ordinary scenes or 10,000 for lore inquiries. Count retained primary prompt spans once, not raw Markdown or follow-up copies. Protect mandatory evidence, scene continuity and the newest exchange before notes; trim optional older exchanges first.

The turn transaction queues vault maintenance; `MTHERIOS_TURN_STORY_VAULT_SYNC_EVERY` controls the server-version interval (default 1, 0 disables turn scheduling). Local compilation needs no provider. To allow a paid Summaries model to annotate new evidence in background batches, set `MTHERIOS_WIKI_CURATOR=1`. The [curator](src/lib/server/wiki/curator.ts) validates references and verbatim quotes, not the truth of a model interpretation. A correction invalidates dependent notes. Keep personal notes below the curator end marker; prior revisions belong to private history, not search.

## Verification and recovery

Run `npm run test:runtime`, focused `npm test -- <test-file>` and `npm run check`. Use synthetic data for prompt tests. Check both Classic and Compact requests, actor visibility and context budgets. Never play a test turn on a real campaign. Provider calls may cost money.

Before deployment, preserve the previous build. Back up PostgreSQL and associated assets before migrations or broad changes. Wait for active turns to finish. Restart through the owning service, verify `/api/health` and the artifact reported by `npm run app:status`, then verify a turn on a designated disposable story. If verification fails, stop and restore a compatible build and data snapshot.

For stale search results, compare `npm run app:wiki -- status --story STORY_ID --json` with the current story revision. Check that source links resolve, superseded evidence is absent and personal notes survive a second sync. Keep the prior vault and database backup until retrieval and rollback checks pass.

Maintain this file as the sole project specification. Keep run reports and generated artifacts outside the repository. Use Git history for past decisions.
