# MythEngine documentation

[Start or inspect an installation](../README.md) · [Product overview](product-overview.md) · [Design goals](vision.md)

## Build a world

- [Create a game with an MCP agent](guides/mcp-authoring.md) or prepare a [database seed](guides/database-seed-schema-prompt.md) or [lorebook](guides/lorebook-generation-prompt.md) for import.
- [Edit culture, relationships and personal lore](guides/scene-evidence.md) and [scope lore to a location](guides/location-lore-authoring.md).
- [Update a character](guides/character-update-workflow.md) and compare the [card the narrator sees](guides/character-projection-example.md).
- [Configure image providers](guides/image-providers.md).

## Run a campaign

- [Check what the Game Master remembers](guides/gm-continuity.md) and interpret request costs.
- [Inspect and refresh the story wiki](guides/local-wiki-core.md).
- [Run chapter summaries](guides/chapter-summary-runner.md).
- [Troubleshoot imports, stalled updates and recovery](KNOWN_BUGS.md).

## Maintain an installation

- [Deploy a private library on Linux](vps.md).
- [Find the code responsible for a behavior](../ARCHITECTURE.md) and [verify a change](../AGENTS.md).
- [Compare retrieval](../evals/memory/README.md) or [replay a synthetic campaign](../evals/replay/README.md).

## Keeping this handbook useful

Put each procedure in one guide. Link to the implementation for defaults and show readers how to check their own installation. Keep completed work in Git history. [Evaluation artifacts](evidence) describe individual runs; [reference materials](reference) are examples, not operating instructions.
