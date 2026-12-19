# Talk to GM: Vertex OOC — 2026-12-19

`t_7c18ae58` · base `547eb9d` · offline only.

On baseline, Pi appended scoped-tool, askJev and scene narration instructions even with investigation off. With investigation on, it also sent function declarations. OOC now uses only its plain-text control instructions and no tools. Retrieval, continuity and ordinary GM tools are unchanged.

Captured native Google JSON at stubbed fetch with synthetic preparation and storage. Investigation off/on, STOP and MALFORMED_FUNCTION_CALL: one request each, no tool configuration or scene directives. STOP reused the answer without a world update; malformed responses failed before turn persistence. No live model or database verification.

`./node_modules/.bin/vitest run --maxWorkers=1 src/lib/server/engine/agentRuns.pi.test.ts src/lib/server/turn/orchestrator.test.ts src/lib/server/ai/geminiNative.test.ts src/lib/server/turn/provider.test.ts` — 242 passed.
