# Conversation continuity and speaker selection — 2026-12-18

Compact GM prompts retain complete recent exchanges when input room allows, reserving mandatory time-skip evidence first. Linked viewpoint changes can use source-validated public events without treating a transcript as public. Corrections respect time and withdrawal. Speaker cards distinguish participants from topics and remote speech from physical presence. The dialogue editor and its receipts select beliefs by believer ID, never a display-name prefix.

## Reproduction

After `npm ci` and `npx svelte-kit sync`, run:

```sh
NPC_CAPTURE=1 npx vitest run --maxWorkers=1 promptPacket.joined
npx vitest run --maxWorkers=1 promptPacket continuityWindow dialoguePass dialogueBeliefs sceneCast characterContext povEvidence recentDialogue sceneCheckpoint src/lib/server/memory/retrieval.test.ts src/lib/server/turn/orchestrator.test.ts
NODE_OPTIONS=--max-old-space-size=3072 npm run check
```

The publication checkout passed 379 tests across 15 files and typechecking with zero diagnostics. In the matched synthetic ensemble at an 8,000-token soft target and 32,000-token input room, complete exchanges rose from three to six and estimated input from 7,624 to 8,426. The public fact remained, the action appeared once, and the absent letter writer's private belief and voice were excluded. These are offline request captures, not generated prose or billed usage. Historical lookups are bounded, and conservative speaker attribution can skip optional edits.
