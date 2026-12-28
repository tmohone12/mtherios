# MCP world and Lore authoring checks

28 December 2026 UTC, Windows PC. [Connection and workflow](../guides/mcp-authoring.md) · [Lore editor checks](lore-editors-2026-12-28.md)

The local build used source fingerprint `bb06a3a60c75728013463da09a52d4c79645ec2ecdb50c981720eb299b96a7fe` and artifact `3e42bf25f2adb7c88b571686237dde30498d359de387205e4aed56db9e773ee8`. Migration 0071 was present. No schema change or model reassignment was needed.

## Reproduction

Build with `npm run build`, then run `npm run eval:scene:db -- --built --replay-omission`. This check uses Docker’s disposable PostgreSQL database, an isolated app and a local model stub. [The stdio exercise](../../scripts/eval-mcp-authoring.mjs) launches the same executable that an agent starts.

| Check | Observed result |
| --- | --- |
| Discovery and limits | The two server modes exposed 112 names including aliases, or 25 names in authoring-only mode. Dispatch also rejected hidden tools. The full manifest matched the running engine. |
| World creation | A bad reference prevented import. Two creations from the reviewed seed had distinct project and story IDs. SQL readback verified remapped player and relationship IDs and secret visibility. A separate test reproduced generated key collisions after truncation or punctuation folding, then passed after the fix. |
| Existing games | An alias conflict rejected the whole batch. Two concurrent saves against the same story revision committed exactly one batch. An unrelated game’s entity ID could not update the selected story. |
| Authoring | Editor readback matched the MCP results. Parent cues survived a child rename. Empty lists cleared only the requested data. Private notes stayed out of the public preview. The bundled XML imported definitions without importing example people. |
| Evidence and locations | An incorrect passage offset failed. Reapplying the original evidence retained its revision. Closing and revoking were distinct. A containment cycle failed, and revising the local rule retained its exception to inherited law. |
| First play | Authoring generated no model requests. One explicit turn in the new game reached the stub with the addressed NPC’s culture and relevant bell custom. |

## Local verification

A PostgreSQL dump was decoded and checked before the restart. The running build and process matched the deployed artifact. The authoring-only connection saved a personal note in the disposable game. A separate same-origin read returned the saved note, a stale clear was rejected, and the other profile data stayed intact.

One real turn through the full MCP connection asked how the NPC marks repaired lanterns. The reply included the authored blue crescent and handle detail. The game moved from turn 4 to 5, with one action and one narration, both scene processing stages completed, and all 37 background jobs complete. The other campaign’s revision, turn, entry count and library count stayed unchanged. The GM receipt reported approximately $0.00228. Two additional calls returned no cost, so the total remains unknown.

The offline suite passed 4,845 tests with 95 skipped. Separate live, local and integration test files were excluded. All 22 runtime checks passed, and the type check reported no errors or warnings. The installed Codex CLI accepted the documented server settings as a temporary override.
