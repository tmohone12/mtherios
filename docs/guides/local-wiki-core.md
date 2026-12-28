# Story vaults and wiki search

PostgreSQL owns campaign records. A story vault contains generated Markdown, and Qdrant holds vectors for search. Edit the story through the application. A refresh can replace files in the generated vault.

## Check freshness without changing the story

Run these commands from the repository root. Confirm the configured target and replace `STORY_ID` with the ID returned by `stories`.

```sh
npm run app:config
npm run app:status
npm run app:wiki -- stories
npm run app:wiki -- status --story STORY_ID --json
```

| Observation | Meaning | Next check |
| --- | --- | --- |
| Vault version behind the server | The Markdown predates a campaign change. | Check for a queued or running sync before scheduling another. |
| Collection exists but the index marker is absent | The collection alone cannot establish freshness. | Compare the target collection and index version with the story status. |
| Vault fresh, index stale | Markdown and vector search can disagree. | Verify the embedding provider and model before indexing. |
| Qdrant unavailable | Collection status is unknown. | Check the service before attempting a rebuild. |

## Refresh a single story

Wait for active writes to finish. Back up the database and assets, and preserve any files you need from the generated vault. Confirm the configured embedding provider and any cost. The default clean sync can replace the vault directory. **Do not use `--dry-run` as a no-write check:** the job can regenerate Markdown before the indexer sees that flag.

```sh
npm run app:wiki -- sync --story STORY_ID --index
npm run app:wiki -- status --story STORY_ID --json
npm run app:wiki -- search --story STORY_ID "a known place"
```

Check `vaultFresh` and `indexFresh` against the same server revision. If the story changed during the sync, inspect the follow-up job before retrying. A job ID alone does not confirm completion. Compare the returned page with a known record.

## Standalone vaults

For hand-maintained notes use a separate vault. Keep source material under `raw/` and maintained pages under `wiki/`. Use `npm run app:wiki -- help` for supported commands and flags. A wiki archive is not a database backup.

[CLI](../../scripts/app-wiki.mjs) · [Vault generation](../../src/lib/server/wiki/storyVault.ts) · [Job processing](../../src/lib/server/jobs/processor.ts)
