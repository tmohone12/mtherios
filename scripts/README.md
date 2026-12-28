# Scripts Directory

Active operational scripts live directly in `scripts/`. One-off historical campaign repair, migration, and lore-seeding scripts are retained in Git history rather than distributed with the application.

## Runtime & Build
- `mythengined.mjs` / `mtheriosd.mjs` — Production server entrypoints (invoked by `server.js`).
- `mythengine-mcp.mjs` / `mtherios-mcp.mjs` expose engine commands over stdio. [Agent authoring](../docs/guides/mcp-authoring.md) covers the tools in `mcp-authoring.mjs` and the optional `--authoring-only` flag.
- `runtime-config.mjs` (+ `runtime-config.test.mjs`) — Runtime configuration and path resolution.
- `build.mjs` / `harness-build-id.mjs` / `build-summary-recovery.mjs` — Production build and build-ID generation.
- `backend.mjs` / `db-env.mjs` / `db-health.mjs` / `db-migrate.mjs` (+ `db-migrate.test.mjs`) — PostgreSQL/Qdrant container and migration helpers.
- `private-access.mjs` / `recovery-private-env.mjs` / `select-local-ai.mjs` — Access and local-AI environment helpers.

## Operational CLIs
- `app-status.mjs` (`npm run app:status`) — Runtime and service health inspection.
- `app-engine.mjs` (`npm run app:engine`) — Execute engine commands against `/api/engine/command`.
- `app-story.mjs` / `app-story-core.mjs` (`npm run app:story`) — Story inspection and management CLI.
- `app-database.mjs` (`npm run app:database`) — World database inspection/import CLI.
- `app-jobs.mjs` (`npm run app:jobs`) — Durable job queue inspection and triggers.
- `app-agent.mjs` (`npm run app:agent`) — Agent run inspection CLI.
- `app-wiki.mjs` (`npm run app:wiki`) & `wiki-core/` — Story vault and wiki indexing tools.

## Benchmarks, Evaluations & Verification
- `npm run eval:scene:db -- --built --replay-omission` runs `eval-mcp-authoring.mjs` through a real stdio client, the built app and temporary PostgreSQL. Build the app first. The lab uses a local model stub.
- `bench-generation.mjs` / `bench-generation-core.mjs` / `bench-memory.mjs` — Performance and memory benchmarks.
- `eval-turns.mjs` / `eval-gm-turns.mjs` / `eval-continuity.mjs` / `eval-faction-settlement.mjs` / `eval-pi-agent-loop.mjs` — Turn and continuity evaluators.
- `test-no-network.mjs` — Vitest setup file blocking live network calls during unit tests.
- `test-auto-character-creation.mjs` / `test-campaign-persistence.mjs` / `test-character-source-persistence.mjs` / `test-text-search.mjs` / `chapter-runner.test.mjs` / `verify-lifecycle.mjs` — Verification suites.
