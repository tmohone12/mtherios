# GM-led turns that left out the update block, and the uncached tail (2026-11-24)

Scope: completed GM-led agent runs of the seven days to 2026-11-24, all stories, read only; one read-only prompt packet of The Black Walls. Live build `e499fe795ad4`. The change below had not run on a real turn when this was written.

## Update block

| GameMaster model | Replies | Without the block |
| --- | --- | --- |
| claude-sonnet-5-5 | 63 | 39 (62%) |
| claude-opus-5-5 | 172 | 22 (13%) |
| google/gemini-4-argon | 119 | 1 |
| google/gemini-4-neon | 69 | 0 |
| z-ai/glm-5.3-flash-uncensored | 6 | 3 |

- Each miss runs the Classifier extraction as the net.
- Not the cause: tool use (all but one miss had none), the story, the action type, or the earlier replies in the conversation (misses were more frequent with fewer earlier replies, not more).
- Cause found in the request: the turn context ended with "Return only GM narration prose for the player action. Do not include JSON, ..." and the reminder asking for the block came right after it. Claude followed the first, Gemini the second.
- Change: GM-led turns no longer receive that line (`gmLedTurnContext`), the reminder says the reply is incomplete without the block, and the instruction no longer says "Write only the passage".
- Not built: asking the GameMaster again when the block is missing. The per-turn context is not cached, so a second request would roughly double the cost of that turn; the Classifier net costs about a tenth of that.

## Uncached tail (The Black Walls, Claude)

- System text 111,300 characters (about 43,000 tokens), cached. Per-turn context about 18,000 characters and the turn message about 2,000 (about 7,500 tokens), not cached.
- The per-turn context is the player sheet (7,100 characters: developments 2,000, current state and memory 3,100, inventory 900, standings 800), four character cards (6,500), scene continuity (2,100), NPC intent (1,000) and facts since the last chapter (500). No stale block was found.
- Moving the slow lines of the player sheet (developments change about every 16 turns, conditions every 128) to the end of the cached system text was costed and not built: a change there also rewrites the cached dialogue, so the net saving is about 3% of a turn's input cost.
- With the 65,000 cap the fixed text takes 43,000 tokens, so on every recent turn the cap dropped the wiki, faction canon and retrieved memory blocks and four exchanges of dialogue, and on one turn also agreements, present entities and threads. Shortening the always-on narrator rules is the remaining lever.
