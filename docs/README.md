# Documentation

The two documents an agent or contributor starts with are at the repository root: [AGENTS.md](../AGENTS.md) (how to work here) and [ARCHITECTURE.md](../ARCHITECTURE.md) (how the system is built). Everything else is here.

| Folder or file | Holds | Status |
| --- | --- | --- |
| [product-overview.md](product-overview.md) | What the product does and for whom | Current, reviewed 2026-09-12 |
| [vision.md](vision.md) | Desired outcomes and the priorities behind design decisions | Current, reviewed 2026-09-12 |
| [guides](guides) | How to do a recurring job | Current; check against the code before relying on a detail |
| [reference](reference) | Outside material kept for comparison | Not a description of this project |
| [evidence](evidence) | JSON receipts written by qualification scripts | Historical; some scripts still read and write these paths, so do not move them |
| [history](history) | Dated plans, reports and release notes, oldest from mid-2026 | Historical; each describes one past run |

## Guides

- [Build a world with an MCP agent](guides/mcp-authoring.md) covers setup, creating a game from a seed and managing existing Lore. See the [MCP authoring checks](history/mcp-authoring-2026-12-28.md).
- [Manage race, culture, religion, relationships and personal lore](guides/scene-evidence.md). See the [Lore editor checks](history/lore-editors-2026-12-28.md), [race and culture release](history/lore-heritage-2026-12-28.md) and [Jade Cup engine and model comparisons](history/scene-evidence-2026-12-27.md).
- [Keeping the Game Master in context](guides/gm-continuity.md) covers recall, request sizes, costs and server settings.
- [chapter-summary-runner.md](guides/chapter-summary-runner.md): the reviewed chapter-only runner.
- [character-update-workflow.md](guides/character-update-workflow.md): how character records are updated.
- [character-projection-example.md](guides/character-projection-example.md): an example character card as the narrator sees it.
- [local-wiki-core.md](guides/local-wiki-core.md): the story vault and wiki tools under `scripts/wiki-core`.
- [location-lore-authoring.md](guides/location-lore-authoring.md): places inside places and scoped lore.
- [lorebook-generation-prompt.md](guides/lorebook-generation-prompt.md), [database-seed-schema-prompt.md](guides/database-seed-schema-prompt.md): prompts for generating a world to import.

## Reference

- [craft-agent-tools.md](reference/craft-agent-tools.md): another role-play product's description of its Game Master and assistant tools, kept as a model for our own.
- [mtherios-visual-data-model.pdf](reference/mtherios-visual-data-model.pdf): a diagram of the data model from the Mtherios era.

## Adding a document

A report on one piece of work goes in `history` as `topic-YYYY-MM-DD.md`, with its date, build and scope. A how-to that should stay true goes in `guides`. A change in how the system behaves belongs in [ARCHITECTURE.md](../ARCHITECTURE.md), not in a new file.
