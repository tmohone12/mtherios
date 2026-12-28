# Memory retrieval benchmark

Run from the repository root with Docker running and the existing `pgvector/pgvector:pg16` image available:

```powershell
npm run bench:memory
# Optional: 1 through 20 measured repetitions per case (default 5)
npm run bench:memory -- 10
# Explicitly opt into paid API calls for the same synthetic fixture:
npm run bench:memory -- 3 --model text-embedding-3-large --max-cost-usd 0.50
```

The command creates a uniquely labeled, disposable PostgreSQL container on a random localhost port, runs the repository migrations, and seeds synthetic records. It never accepts or uses your live database URL. The database is held in temporary container storage and removed in `finally`, including on ordinary errors. A forcibly terminated process may leave its uniquely named `mtherios-memory-bench-*` container behind.

No server, workers, saved setting changes, or new dependencies. The default run makes no paid model calls. Vite resolves the real TypeScript modules and process-local environment; SQL candidate selection, embedding, ranking, visibility filtering, and packet rendering are the actual application implementations. Fixtures call those modules directly, not the HTTP route.

The explicit `--model text-embedding-3-large` option adds a semantic experiment after the two baselines. It uses only `OPENAI_API_KEY` or `OPENROUTER_API_KEY` from the process environment after the existing env-file loader runs; saved application credentials are not used. It requires an explicit positive `--max-cost-usd` run-wide cap. Model access and provider permissions must already allow the request. This runner does not change them.

The semantic experiment requests 3,072 dimensions, the model's full default output size per [official OpenAI documentation](https://developers.openai.com/api/docs/guides/embeddings). It replaces **all synthetic memory vectors** before querying, so models/dimensions are never mixed within a run. Corpus and query calls are charged against the declared cap; missing or malformed `usage.cost` aborts before another provider request, and the runner stops before the next request after cumulative reported spend exceeds the cap. No live story text is sent. The requested model, dimensions, returned model/usage, and post-timing vector-only top-five neighbors are recorded. Provider latency includes response telemetry parsing; it is not directly comparable to purely local compute time.

## What is measured

September 17 additions: three required regressions cover relevance ordering before candidate caps, a correction without shared query words, and a two-hop correction chain. These add 96 synthetic records (90 crowded-search distractors, one target, five revision records). The runner exits nonzero if a required answer is absent, a forbidden record appears, or its packet exceeds budget. Earlier reports and corpus counts below describe their recorded versions, not this expanded fixture.

- 32 fixed regression cases: 27 positive recall cases and 5 exclusion-only cases. Gold facts and query variants are in `fixture.mjs`; they were authored before the first run.
- 105 separate held-out cases cover durable promises, aliases, callbacks, recurring NPC facts, corrections, relationships, history, long passages, and exclusions. They are authored in `heldout.mjs` and scored separately so tuning against the regression fixture cannot inflate the generalization result.
- The current synthetic corpus has 274 memory records (including 240 distractors and 21 held-out records), 400 transcript entries, three events, one NPC belief, and two stories.
- Exact wording, paraphrases, low-importance archive retrieval, both sides of the 200-entry transcript boundary, corrections, secret visibility, control-text exclusion, and small/long packet handling.
- `local-hash-768` versus embeddings disabled, plus an opt-in local-hash hybrid-rank comparison, using the same corpus. This is the saved provider configuration at the time of the baseline, not a dynamic reading of your saved settings. The hybrid comparison is benchmark-only unless `MTHERIOS_MEMORY_RANKING_MODE=hybrid` is explicitly set; it does not change saved settings.
- Recall@1/5/10 uses the production top-32 ranking trace. MRR is truncated at 32. Packet recall requires the gold node to be selected; answer recall additionally requires its answer substring in the rendered packet. Exclusion-only cases do not inflate recall.
- Latency includes database retrieval, query embedding, ranking, and rendering. One warm-up per query is excluded, then queries run serially in rotating order. Container setup, migration, seeding, and module loading are excluded. Hash runs before text-only; this is not a concurrency/load test or a precise causal estimate of vector overhead.
- Token-budget compliance uses the application's character/4 estimate, not a model tokenizer.

Raw JSON reports include queries, gold answers, individual timings, packets, traces, group scores, fixture/source hashes, and Git HEAD. They also declare the measurement boundary explicitly: candidate recall and packet answer retention are measured per mode, while downstream narrator use is `not_measured` until a fixed, provider-backed generation run has an explicit spend cap. HEAD alone does not describe the dirty working tree. Retrieval warnings, missing vector signals, accidental vectors in the text-only baseline, and unstable selections fail the run. Low recall is reported without modifying the algorithm or failing the command.

This does **not** benchmark extraction quality, canon updates, chapter/arc summaries, Qdrant/wiki retrieval, full narrator prompt assembly, or whether an LLM uses the retrieved facts. In particular, GM-visible secrets are intentionally allowed; narrator/NPC secret leakage requires a separate generation benchmark. The repository's separate replay harness records prompt inclusion and observed narration detectors. This small synthetic set is a diagnostic baseline, not a general campaign-memory accuracy claim.
