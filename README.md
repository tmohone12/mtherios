# MythEngine

A local AI role-play engine for long campaigns, formerly called Mtherios (Therios). A Node server owns the stories, the model calls and the background work; a SvelteKit browser client plays and edits them. Work in progress.

## Start

Requirements: Node 22.19 or newer and Docker Desktop.

1. Copy `mythengine.config.example.json` to `mythengine.config.json` and `.env.example` to `.env`, then add your provider keys. Both files are ignored by git.
2. Run `Start.bat`, or `powershell.exe -ExecutionPolicy Bypass -File start.ps1`. It installs dependencies, starts PostgreSQL and Qdrant in Docker, applies database migrations, builds the app if no build exists, and serves it on the configured port.

For development with rebuild on change: `npm run app:dev`.

## Commands

| Command | Does |
| --- | --- |
| `npm run app:status` | Reports the running app, its build and its services |
| `npm run app:engine -- --help` | Engine commands from the terminal, the same ones the browser uses |
| `npm test` | Unit tests |
| `npm run eval:continuity` | Compare classic and compact GM requests offline |
| `npm run eval:turns -- --gm-continuity` | Replay synthetic stories on disposable PostgreSQL in Docker |
| `npm run check` | Svelte and TypeScript checks |
| `npm run build` | Production build into `build/` |
| `npm run backend:up`, `npm run backend:migrate` | Start the Docker services, apply migrations |

## Documentation

[Keeping the Game Master in context](docs/guides/gm-continuity.md) explains recall, token receipts and server settings.

[Build a world with an MCP agent](docs/guides/mcp-authoring.md) covers connection settings, seed previews and editing a story’s Lore.

- [AGENTS.md](AGENTS.md): how to work in this repository.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the system is built and which file owns what.
- [docs/README.md](docs/README.md): product overview, guides, reference material and dated history.
