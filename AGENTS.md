# Working on MythEngine (Therios)

This file is the working agreement for any coding agent in this repository. [ARCHITECTURE.md](ARCHITECTURE.md) is the system reference. [CLAUDE.md](CLAUDE.md) only points here.

MythEngine is a local AI role-play engine for long campaigns: a Node server that owns the stories, the model calls and the background work, and a SvelteKit browser client that shows and edits them. The project used to be called Mtherios (Therios); that name survives in identifiers, environment variables (`MTHERIOS_*`), database names and a few file names (`scripts/mtheriosd.mjs`). Treat both names as the same project and do not rename identifiers in passing.

## Read this much, then the code

| Need | Read |
| --- | --- |
| How to work here | This file |
| Which part of the system owns a behavior | [Where to look](#where-to-look), then the matching section of [ARCHITECTURE.md](ARCHITECTURE.md) |
| What the product is for | [docs/product-overview.md](docs/product-overview.md), [docs/vision.md](docs/vision.md) |
| How to do a recurring authoring or maintenance job | [docs/guides](docs/guides) |
| Why something was built the way it was | [docs/history](docs/history), dated; evidence of one past run, never a current requirement |

Do not load every document first. Find the owner, then read the implementation, its callers, its contract in `src/lib/contracts` and its tests. Where a document and the code disagree, the code is right and the document needs fixing.

## This checkout is the live game

The user plays on the app served from this folder. There is no separate production copy.

- The server is `node server.js` on `http://127.0.0.1:5173`, started by [start.ps1](start.ps1). Its process id is in `data/logs/app.pid` and its logs are `data/logs/app.stdout.log` and `data/logs/app.stderr.log`. The user reaches it from other devices through Tailscale Serve, so any downtime shows up for them as a 502.
- PostgreSQL (port 5433) and Qdrant (port 6335) run in Docker ([docker-compose.yml](docker-compose.yml), `npm run backend:up`). After a PC restart Docker Desktop may be down, and then the app is down too.
- Local settings and secrets are in `mythengine.config.json` and `.env`, both ignored by git. Never print, commit or copy their keys.
- `data/` holds the stories' uploads, vaults, logs, exports and database dumps. It is ignored by git and is not a database backup by itself.
- Editing source changes nothing the user sees until the app is rebuilt and restarted. See [Deploying](#deploying).

## How to work

- Carry the request through to the result the user asked for. Decide routine details from the code. Ask only when the answer changes what gets built or needs the user's permission, and keep doing independent work while waiting.
- Stay in scope. A focused fix is not a reason to rewrite a subsystem, repair a campaign or redeploy.
- A request for a plan produces a plan. A review is read-only unless fixes are requested.
- Run `git status --short` before editing. The tree often holds uncommitted work that is already live; keep it. Commit or push only when asked, and stage only the files that belong to the change.
- Write to the user in plain language: what was found, what changed, what is still unverified.

## Where to look

| Task or symptom | Section of ARCHITECTURE.md | Establish before changing behavior |
| --- | --- | --- |
| Startup, wrong process, wrong data folder | [Runtime and entrypoints](ARCHITECTURE.md#runtime-and-entrypoints) | Which process is running, its URL and data root, Docker health |
| A turn: narration, context size, model settings, GM-led turns | [Server turn and prompt flow](ARCHITECTURE.md#server-turn-and-prompt-flow) | A saved example turn, the effective settings, the request that was actually sent |
| Missing recall, stuck processing, chapters, arcs, sagas | [Memory, retrieval, and durable processing](ARCHITECTURE.md#memory-retrieval-and-durable-processing) | Which job, its status and receipt, the source turns it covers |
| HP, conditions or items wrong after a turn | [Gameplay effects](ARCHITECTURE.md#gameplay-effects-hp-conditions-and-items) | The turn's effect receipts, its extraction job, the stored record, the next prompt |
| Character edits, player sheet, record consistency | [Canonical world editing](ARCHITECTURE.md#canonical-world-editing) | The record's id and revision, the update contract, what was saved |
| Places inside places, inherited lore | [Locations and inherited lore](ARCHITECTURE.md#locations-and-inherited-lore) | Containment links, scoped facts, the turn and revision |
| Plot Director, factions, World Chronicle | [Plot Director and autonomous factions](ARCHITECTURE.md#plot-director-and-autonomous-factions) | Pending or applied state, source events, which actors may decide, the clock |
| Wiki search, exports, imports | [Vaults, imports, and portability](ARCHITECTURE.md#vaults-imports-and-portability) | What is canon and what is a derived copy, the embedding settings |
| Anything on screen: navigation, theme, shared components, World panel | [UI layer](ARCHITECTURE.md#ui-layer) | The owning store or component, the shared `ui/` piece to reuse, the design guard, phone and desktop widths |
| Offline, PWA, browser cache | [Browser and offline boundaries](ARCHITECTURE.md#browser-and-offline-boundaries) | The server value, the browser's copy, what is rendered |
| Benchmarks and evaluations | [Development, evaluation, and release evidence](ARCHITECTURE.md#development-evaluation-and-release-evidence) | Whether the mode sends real turns or spends money |

## Boundaries to keep

- PostgreSQL is the authority for every story. The transcript is evidence. Markdown vaults, vector indexes and browser storage are derived copies and can be rebuilt.
- Keep these apart: accepted canon, what an NPC believes, historical evidence, future intent, and GM or out-of-character instructions. Keep source links, secrecy and point-of-view limits intact.
- Browser, CLI and MCP all go through the same engine commands (`/api/engine/command`, [command.ts](src/lib/server/engine/command.ts)). Add behavior there, not in one client. The browser has no turn engine.
- Validate model output before it changes a record. A model's proposal is not applied state.
- Fix the shared owner of a behavior and check everything that uses it.
- In updates, a list that is left out keeps its values and `[]` clears it. Location containment uses directed `part-of` links.
- Importing a snapshot does not advance the world. Deleting a message removes what the engine made from it ([entryTraces.ts](src/lib/server/memory/entryTraces.ts)); a chapter already written from it keeps its text.
- Use what the project already has. Add a service, model call, abstraction or dependency only when the request needs something the current code cannot do.

## Story data

- Do not play turns on the user's own stories. Test on the disposable game, "Phase 4 disposable game" (`story_dad7ef54-ec13-4329-baa3-c5a60fbaec74`).
- Change story records through engine commands, not SQL: `npm run app:engine -- command --story <storyId> --command <name> --args '{...}'`. `npm run app:engine -- --help` lists the shortcuts.
- Before editing or rewinding a story's records, save what is there: a JSON copy of the affected records, or a database dump for anything wide, in `data/backups/` with the story and the date in the name.
- Real turns cost the user money. Keep test turns few and say what they cost when it is more than a few cents.

## Verifying

Pick the smallest set of checks that proves the change.

| Change | Evidence |
| --- | --- |
| Documentation | Links and paths resolve, commands exist, `git diff --check` |
| Server logic or a contract | The affected tests (`npm test -- path/to/file.test.ts`), the callers, `npm run check` when types change |
| UI or settings | The affected tests including the design guard, the rendered result at phone and desktop width, the saved server value when it persists |
| Prompt, retrieval or model routing | The built request and effective settings, focused tests, the receipt of a real turn |
| Anything deployed | Build, the running process and build id, health, and one real turn on the disposable game |

- `npm test` runs Vitest over `src/**/*.test.ts`. The test setup blocks real network calls on purpose; do not work around it. Measure provider behavior with real turns on the disposable game.
- Files named `*.live.test.ts`, `*.local.test.ts` and `*.integration.test.ts` may need a database, a local model or paid calls. Read one before running it.
- Passing tests do not prove the live app changed. A healthy `/api/health` proves only that the server started.

## Deploying

Deploy when the user asks for the change to be live, or when the task plainly includes it.

1. `npm run build` (writes `build/` and `build/mythengine-build.json` with the build id).
2. If a migration was added under `drizzle/`, take a database dump first, then `npm run backend:migrate`.
3. Wait until no turn is running (no `agent_runs` row is `queued` or `running`).
4. Stop the process named in `data/logs/app.pid`, start `node server.js` again detached with the same log files, and write the new pid. This takes two to three seconds. Running `start.ps1` for a restart is much slower because it also restarts the backend and reruns migrations.
5. Probe `/api/health`, then play one real turn on the disposable game. Fix or roll back before anything else if that turn fails.

On this machine `pwsh` is not on PATH; use `powershell.exe -ExecutionPolicy Bypass -File start.ps1 -NoBrowser`. A server started from an agent's own shell can die with that shell, so start it detached (`Invoke-CimMethod Win32_Process Create`) or ask the user to start it from their terminal. After a PC restart the order is Docker Desktop, `npm run backend:up`, then the server.

## Things that have gone wrong before

- **Line endings.** `scripts/**/*.mjs` must stay LF ([.gitattributes](.gitattributes)); `ARCHITECTURE.md` is CRLF. An edit script has to keep the ending the file already has.
- **Shell heredocs** mangle backslashes and quotes in source. Write a script file and run it instead.
- **Bundling.** When a file statically imports a module that another file loads with `await import()`, check the built output for the function you call. A build once dropped an optional parameter this way and refused every turn while tests and the health probe were green.
- **GM-led is the default.** Tests of the older helper-model pipeline must set `gmLed: false`. Tests that reach summaries or the chapter character refresh mock `gmLedModels`.
- **Svelte.** An apostrophe inside a single-quoted string in a `.svelte` file breaks the type check, not the tests.
- **Prompt caching.** Any change to the cached part of the narrator's system prompt costs a full cache miss on the next turn. Put text that changes every turn at the end of the request.
- **Migrations** are numbered SQL files in `drizzle/` and are applied to the live database. They are not undone by reverting source.

## Folder layout

| Path | Holds |
| --- | --- |
| `src/routes` | The SvelteKit app shell and the HTTP API under `src/routes/api` |
| `src/lib/server` | The engine: `turn/` (a turn from request to saved result), `engine/` (commands, records, agent runs, models, content), `jobs/` (durable background work), `memory/`, `factions/`, `plotBrain/`, `wiki/`, `db/` (schema) |
| `src/lib/contracts` | Shared shapes and rules used by server and browser |
| `src/lib/components`, `stores`, `services` | The browser UI, its state, and its clients for the server |
| `scripts` | Server entry (`mythengined.mjs`), configuration (`runtime-config.mjs`), build, database and Docker helpers, the `app-*` CLIs, the MCP server, `wiki-core/`. Files named `repair-*`, `seed-*`, `verify-*` and the `.py` files are one-off jobs for past stories: history, not tools to rerun |
| `drizzle` | Database migrations |
| `evals`, `experiments` | Evaluation fixtures and the Pi role-play prototype that some tests import |
| `docs` | Documentation, see [docs/README.md](docs/README.md) |
| `data`, `build`, `.svelte-kit`, `node_modules` | Local data and generated output, all ignored by git |

Keep the root as it is: configuration, the three entry files, `README.md`, `AGENTS.md`, `CLAUDE.md`, `ARCHITECTURE.md`. New notes, plans and reports go under `docs/` (a dated report in `docs/history`). Screenshots, logs, probe scripts and other working files go in a scratch folder outside the repository or under `data/`, never in the root. Test evidence files go in `.codex-run/`, which git ignores.

## Keeping the documentation true

- Working rules change here. System behavior changes in [ARCHITECTURE.md](ARCHITECTURE.md), in the same change as the code. Product direction changes in [docs/vision.md](docs/vision.md).
- A measured result goes in a dated report with its date, build and scope, not into the general documents.
- Link to the owner of a fact instead of copying it. Label a plan as a plan.
