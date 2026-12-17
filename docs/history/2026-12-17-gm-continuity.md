# Game Master continuity comparison, 17 December 2026

**On the full GM submission after 9,999 exchanges, input fell from 30,023 to 6,657 estimated tokens (77.8% fewer).** Automatic memory supplied the required evidence in both modes. There was one narrative call in each run. An explicit lookup needed two calls in a separate case. A request budget alone cannot predict a bill.

The checkout was based on [master 96ccc54](https://github.com/tmohone12/mtherios/commit/96ccc54eefb62ef1d5da9fd3935940a940a525a9). The tests used synthetic stories and no remote model, account key or paid request. See [the operator guide](../guides/gm-continuity.md) for settings and rollback.

## GM submissions through the app

[The database replay](../../scripts/eval-gm-turns.mjs) ran the same player inputs through the agent path used by the app. It used separate stories with equivalent starting state, real validation, transaction commits, turn receipts and deterministic simulated model responses. Each serialized request was compared with the captured outbound JSON. Counts use the engine’s tokenizer estimate for the OpenAI-compatible request, including the system prompt, selected records, dialogue, action, two dice tools and response instructions. Output tokens are separate.

| Ordinary submission | Classic input | Compact input | Reduction |
| --- | ---: | ---: | ---: |
| Hand the letter to Mara | 12,003 | 5,577 | 53.5% |
| Return to the letter after saving | 12,465 | 5,458 | 56.2% |
| Ask about Redfall on turn 10,000 | 30,023 | 6,657 | 77.8% |

- The inventory changed from Ilan to Mara once. Resending the same client turn produced no extra call or entry. The next compact request named the current holder and omitted the previous ownership page. A verified checkpoint reused notes from the unchanged prefix. The clock, turn and source reference matched the saved scene.
- The long campaign held 19,998 transcript rows, 499 completed chapters, 49 arcs, four sagas and 19 recent exchanges. With automatic memory enabled, **both** GM requests included the truce object, the prince’s order, the outstanding seven silver crowns, a burn, the amber key, Mara’s belief about her brother and the interrupted question. The old debt appeared at transcript position 19,501, more than 200 turns before the question. The replay checked access to the evidence and the saved state. The local-model comparison below assesses prose separately.
- With a 10,240-token model window, the engine left room for 2,048 narration tokens, 2,000 update tokens and 544 framing tokens. The reduced input target was 5,648. It sent 4,824 and retained the same evidence.
- With investigation and research enabled, an inscription at position 51 was absent from the initial 7,188-token request. A recorded `campaign.entriesAround` tool call returned the original wording. Two completed requests totaled 14,748 estimated input tokens. The simulator’s usage and cache numbers only test whether the receipt combines calls correctly. They cannot measure actual cache savings or price.
- Fifty newer hidden or noncanonical matches competed with the old chapter for 32 places. Applying visibility and retraction rules before taking the best 32 recovered the correct chapter without disclosing those matches. After a correction, the request still excluded the chapter and its parent summaries 85 events later. The unrelated debt remained visible.
- Other cases covered hearsay, hidden faction resources, changed territory and fleet size, linked family history, a correction older than the event tail, and transcript replacement after over 19,000 intervening entries. Adding 1,100 newer character records tested whether an alias and a family link still reached an offstage character.
- A viewpoint test retained a public harbor bell and excluded the spy papers hidden in it. In a separate database replay, Mara recalled the pennant she witnessed. Neither the initial request nor a follow-up search included the assassin or a hiding place known only to the player. The same private information was present in a timeline event, campaign fact, thread and mixed-audience memory. The test also covered continued and unresolved viewpoints.
- A direct question kept the public procession memory while excluding a private thought and a recollection derived from it. A later private reflection retained both memories.
- Direct matches used no embedding request. A hidden result did not suppress a permitted fallback. One unresolved query reached the simulated embedding provider and the real pgvector search. Economy mode skipped automatic embeddings.
- A missing or out-of-date wiki stayed off the turn’s critical path. With the current version available, the request included the relevant lore page and the separate memory. The database supplied the fact even with no wiki present.

## Isolated request comparison

[The provider capture](../../src/lib/server/evals/gmContinuity.ts) fixes the same two tools and intercepts the actual serialized body before dispatch. It deliberately leaves automatic memory empty so that retrieval from chapters is separately testable. This is why these counts differ from the full submissions. The original hierarchy retained the prince’s order but dropped the white rook from chapter two in this test. The compact selector recovered both. The council fixture includes four detailed characters and a long exchange.

| Fixture | Classic input | Compact input | Reduction |
| --- | ---: | ---: | ---: |
| long-campaign | 29,339 | 6,201 | 78.9% |
| crowded-council | 56,645 | 7,688 | 86.4% |
| redfall | 28,785 | 6,258 | 78.3% |
| correction | 6,470 | 4,244 | 34.4% |
| belief | 7,042 | 4,863 | 30.9% |
| refusal | 6,453 | 4,330 | 32.9% |

The long fixture’s stock writing instructions went from 1,234 to 700 tokens, the update instructions from 2,094 to 904, stable reference and history from 13,535 to 698, and dialogue from 11,329 to 2,985. These are component estimates. Request totals include the rest of the payload and framing. The classic ceiling of 80,000 tokens was never assumed to be the actual input.

Offline tests also captured the crowded request on Anthropic, OpenRouter with Claude or Gemini, and a local OpenAI-compatible route. Each estimate stayed under 8,000 tokens. Each capture retained the action, dice tools and key evidence. These checks used the application’s request builders before dispatch. They do not measure a hosted model’s actual tokenizer, billing or cache policy.

For an independent baseline check, a separate Vite loader supplied the original tracked TypeScript modules from `git show 96ccc54:<path>` to the fixture. It verified the original prompt, preset, GM contract, orchestrator and agent modules were loaded. All six classic request bodies matched the original SHA-256 hashes.

<details>
<summary>Classic serialized request hashes</summary>

| Fixture | SHA-256 |
| --- | --- |
| long-campaign | `b8fa50ac52b3ebc53818a8b4ca0ed56e8a5ebf49fcf809a8a6ee29613547f2e3` |
| crowded-council | `464a1d48cc4e74b5d83bc18ff3ecc02fba399f39fe49871361378aaf67d34db6` |
| redfall | `24f889c624d80ffdd657f2dcfd88e6d87550b180864dc52e23b1772fa3310d41` |
| correction | `2e552f8ea7dace81ad9ce91d2b3ad32c4c52b838d2942501c72dbe21ecb595e3` |
| belief | `db03250ec6979aea406ebf8515babb1071ef173faceb8924ba76469924366607` |
| refusal | `669ae5ddd9aae17b3ecf6a353ba8fc045ba56fd926c224f4c015161013a07bb8` |

</details>

## Database work before inference

Each mode loaded the same PostgreSQL 16 history, prepared the selected context and serialized a request. After one warmup per mode, the harness alternated their order for seven samples each. Medians below describe this local run on temporary storage. They exclude inference, background indexing and the separate automatic memory packet.

| Measurement | Classic | Compact |
| --- | ---: | ---: |
| Full chapter rows loaded | 499 | 7 |
| Serialized context, bytes | 1,354,785 | 344,543 |
| Estimated request input | 29,479 | 6,303 |
| Context load, ms | 19.02 | 26.71 |
| Through request serialization, ms | 42.23 | 40.29 |
| Summed SQL execution, ms | 13.72 | 13.2 |
| Shared block visits | 844 | 862 |
| Temporary block reads and writes | 0 | 0 |
| Retained PostgreSQL memory in use, bytes | 31,205,240 | 31,214,848 |
| Retained PostgreSQL allocation, bytes | 42,526,528 | 42,534,720 |

The application received 74.6% less serialized context. Ranking old chapters takes additional work. This run establishes no general reduction in server RAM or database latency. SQL execution and block visits come from `pg_stat_statements` on the isolated database. Counts include repeated buffer visits. The memory figures sum `pg_backend_memory_contexts` on all eight pooled connections after each sample, including measurement overhead. Shared buffers, peak memory and application heap use are outside that figure.

## What else can cost tokens

The optional helper path in [the standard replay](../../scripts/eval-turns.mjs) used a separate classifier. In three short scenarios the compact narrative request took 1,472–2,022 estimated tokens, with another 9,560–9,596 for the classifier including its structured response schema. A roll added a narration continuation.

With the wiki index missing, two classic lookups hit the eight-second timeout. We repeated the three cases without a roll, in separate runs with local inference stopped. Classic took 7,937–8,361 ms and compact took 218–363 ms. Skipping the stale or missing index accounts for most of the difference. These figures exclude real model latency and cannot predict savings with an up-to-date wiki.

The default GM-led submissions above carried the update in the same reply. Opt-in helper calls, research, dice, retries, provider reasoning, generation and background jobs can raise total use.

All three standard scenarios passed with and without a roll. Negative controls that omitted the character description, leaked a secret or lost the expected ownership change failed their intended checks. The extended agent replay exercised NPC decisions, faction consequences, quiet scenes, exact reads, streaming, retries and interrupted commit recovery. It also confirmed that retired review jobs drain without a paid request.

## Local prose comparison

The [local comparison](../../scripts/eval-continuity.mjs) used [Qwen3 4B Instruct 2507 Q4_K_M](https://ollama.com/library/qwen3:4b-instruct-2507-q4_K_M) through a local Ollama instance on CPU. The model download was 2,497,293,803 bytes. All runs used the same model digest, `0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0`. Temperature was zero, seed 42, context 40,960 and the output limit 2,048. The script sent the messages and two tool definitions from each captured request. It used no cloud account. Provider charges were $0. Hardware and electricity still have a cost.

The four questions tested a precise historic detail, a correction, a mistaken belief and a refused exchange. These tests keep the automatic memory packet empty so they can isolate what the GM gets from the briefing. A separate database run above exercised retrieval with the packet on.

All eight runs finished with a normal stop and no tool call. Their input hashes match the captured requests for this build. Counts below come from Ollama’s own tokenizer and include both input and output. Times add prompt evaluation and decoding. They exclude queueing on the shared local runner. Update checks apply the JSON schema and evidence quote checks to the raw reply before any salvage or repair. A passing update can still accompany inaccurate narration.

| Question | Classic in / out | Compact in / out | Classic time | Compact time | Update classic / compact |
| --- | ---: | ---: | ---: | ---: | --- |
| Redfall | 28,749 / 1,285 | 6,202 / 253 | 3,668 s | 247 s | fail / pass |
| Hearing | 6,417 / 398 | 4,181 / 181 | 265 s | 114 s | fail / pass |
| Private order | 6,991 / 1,081 | 4,800 / 290 | 391 s | 162 s | fail / pass |
| Refused key | 6,403 / 1,151 | 4,269 / 161 | 354 s | 125 s | fail / pass |

Across the four questions, the local model counted **48,560 classic input tokens and 19,452 compact input tokens**, a 59.9% reduction. The replies also became shorter, from 3,915 output tokens to 885, in part because the model omitted speculative state updates.

- **Redfall.** Both named the prince and seven silver crowns. Classic substituted a copper ring. Compact identified the white rook, then invented a stone tablet and called Mara’s brother Ilan’s brother.
- **Hearing.** Both kept Thursday at the Glass Tower and neither named the poisoner. Classic invented a toll post. Compact added a year and claimed the tower was open.
- **Private order.** Classic gave Mara knowledge of the prince’s private order and confused whose brother had been left behind. Compact preserved Mara’s mistaken belief and kept the order out of her answer, but the narrator invented a supply trip and a storm to explain Ilan’s absence.
- **Refused key.** Both remembered the bailiff. Classic had Mara say she would keep the key while narrating it in Ilan’s hand. Compact clearly left it with Ilan until the bailiff arrived, but supplied another unsupported year.

The four compact answers each proposed an empty update. That is a valid response to a question with no state change. All four classic answers included a character development in the wrong format. The table grades raw updates before the engine tries to recover any valid changes.

This was one small quantized model, one seed and four synthetic questions. The questions were also used during prompt development. The results describe these examples and cannot estimate an error rate for other campaigns or narrators.

### A transfer across two saved turns

For this additional local check, 17 previous exchanges each contained one accounting sentence instead of 22, to shorten CPU evaluation. The classifier was off to isolate the GM’s own changes. The two actions were “I hand Mara the Sealed Letter” and “I ask Mara to repeat the password and keep the letter safe.”

A temporary harness captured the app’s messages and tool definitions, sent them to the same local model, then replayed each reply only when the SHA-256 of that input matched. The second request included the first turn’s committed result. We inspected inventory, agreements, character records, narration and warnings after both transactions. This extra experiment is separate from the shipped scripted replay.

| Local request | Classic in / out | Classic owner | Compact in / out | Compact owner |
| --- | ---: | --- | ---: | --- |
| Deliver | 5,550 / 945 | Ilan | 3,167 / 379 | Mara |
| Ask again | 6,387 / 791 | Ilan | 3,232 / 817 | Mara |

- Both versions repeated the correct password on the second turn. The classic replies described Mara accepting and keeping the letter, but the first omitted the transfer effect. The database still named Ilan as owner.
- In compact mode, the model narrated acceptance and supplied a matching, quoted transfer. It also added an extra closing bracket in a character record. Before the parser fix, that syntax error silently lost the transfer. Replaying the same answer after the fix recovered the complete object, logged a warning, discarded the invalid character change and transferred the single item once.
- On the next compact request Mara held the letter and Ilan no longer carried it. The model kept the unrelated brass-seal promise open in the prose. The server rejected unsupported changes to trust, a bond, equipment and the promise. Only one copy of the letter existed after each turn, and the agreement remained active.
- The separate scripted replay tested a refusal with no quoted transfer. The letter stayed with Ilan. The quoted ringing of the bell fulfilled one promise while the seal promise stayed open. An unsupported trust increase was rejected. A quoted alliance on the next turn changed the bond, goal and affinity.

## Verification scope

Build `4e8f582b8413`, artifact `39d48fed8860`, passed the production build and TypeScript and Svelte checks. Vite still reports mixed static and dynamic imports and some output chunks over 500 kB. The offline suite passed 4,038 tests across 364 files and skipped 99 tests. This run excluded files marked live, local or integration. A separate PostgreSQL run passed 57 selected integration tests across 12 files. The runtime checks passed 20 tests. The new index was applied only in disposable databases.

The GM replay passed 13 checks, counting the two modes of the letter case separately. The extended agent replay passed 15 scenarios. The Memory panel and settings were rendered with synthetic values on desktop and phone layouts. These checks do not measure a hosted VPS, live user data or a paid provider.

## Reproduce

From a checkout with dependencies installed, run these commands. The first captures requests without a database. The remaining commands need Docker and a locally available `pgvector/pgvector:pg16` image. They start their own temporary database and use simulated provider replies.

```sh
npm run eval:continuity
npm run eval:turns -- --gm-continuity
npm run eval:turns
npm run eval:turns -- --roll
npm run eval:turns -- --agent-loop
```

To compare the standard replay in classic mode, set `MYTHENGINE_CONTEXT_MODE=classic` for the `npm run eval:turns` process only. The dedicated GM comparison switches modes itself.

The full agent replay creates a temporary source directory for its document-tool fixture. In a protected checkout such as a Codex worktree, set `MYTHENGINE_REPLAY_SOURCE_PARENT` to an ordinary writable project directory outside the protected tree. For a deliberate negative control, append `-- --mutation secret-leak`, `-- --mutation missing-fact` or `-- --mutation wrong-state` to `npm run eval:turns`. Each is expected to exit unsuccessfully.

For the optional local prose test, use a running local Ollama server and an already installed model. The script requires an exact local model name. It never downloads models or reads the app’s narrator settings. The default port is 11434. The example uses the isolated port from this run.

```sh
npm run eval:continuity -- --local-model qwen3:4b-instruct-2507-q4_K_M --port 11498
```

Use `--mode classic` or `--mode compact` to isolate a mode and `--scenario redfall,correction,belief,refusal` to select cases. Check actual narration, tool calls, finish reason, update validity and the saved state separately. Keyword matches alone can miss an invented past or the wrong owner.
