# Turn cost baseline and the 50k input cap (2026-11-23)

Scope: The Black Walls (`story_black_walls_298ac`), read only: `api_call_logs`, turn receipts on `story_entries`, saved agent runs and the debug prompt packet. Live build `28a53fca7985`. The change described at the end is in the working tree and was not deployed or run on a real turn when this was written, so its numbers are a projection.

## What a turn sent

- The narrator request was 87% of all input tokens over three days (16.0M of 18.4M). Chapter, arc, character and faction jobs on the GameMaster model were 1.6M; the Classifier, Jev, the Plot Director and the faction planner together were under 1M, on cheap models.
- On `claude-sonnet-5-5` (native Anthropic, 38 turns on 2026-11-23): 58k to 88k input tokens a turn, growing about 1.5k a turn through the 20-turn chapter window. On `google/gemini-4-neon` the same prompts were 38k to 65k.
- Providers count the same text differently: 2.63 characters per token on Claude, 3.96 on Gemini. The receipt's own estimate (`gpt-tokenizer`) said 50.6k for a request Anthropic billed as 77.5k.
- One request, in order (characters, last GM-led turn of the day): preset and story header 45.9k; reference 12.8k (World state 9.2k, player identity 3.5k); canon timeline 28.4k; settled campaign facts 9.0k; GM-led instruction and situational sections about 13k; dialogue 45.7k (5k at the start of a window, 68k at the end); the turn's context 34.2k; the turn's message 10k to 23k, of which the affinity read was 7.3k.
- Fixed text (everything ahead of the dialogue) is about 109k characters: 41k tokens on Claude, 27k on Gemini.

## What the cache did

- Warm Claude turns read about 80% of the request from cache. The uncached tail (the turn's context and message) was 14k to 18k tokens and is about 60% of a warm turn's cost at Anthropic's read discount.
- Six of the 38 Claude turns rewrote the cache (about 50k tokens at the one-hour write price each, four to five warm turns' worth):
  - A faction record edit changed a World state line, which sat ahead of the canon timeline: 16:36 UTC (+7 characters) and 19:12 UTC (+43 characters). Read 0, wrote 47.8k and 50.2k.
  - A `/pov` turn is not GM-led and sends a different tool list, so it has its own cache: 17:10 and 20:19 UTC read 0. Returning to a GM-led turn read the GM-led cache again when it was under an hour old.
  - A chapter landing (18:09 UTC) kept the instructions and reference (21.6k read) and rewrote the rest (25.0k).
  - The first turn after switching model.
- Turns up to 19 minutes apart read the cache on Claude (one-hour markers).
- Gemini that morning read the cache on 11 of 62 turns, including misses 90 seconds apart, and a third of requests met an upstream 429 and were retried. Not explained here.
- 24 of 31 GM-led turns on Sonnet closed without an `<update_world>` block, so the Classifier extraction ran for them (about 18.7k input tokens each on `z-ai/glm-5.3-flash`).

## The change

- The World state moved behind the canon timeline, with its own cache boundary ahead of it. A faction edit or a replaced fact now re-sends the World state, the facts and the dialogue, not the instructions or the history.
- A cap of 50,000 provider input tokens on the narrator request (`MTHERIOS_TURN_INPUT_TOKEN_CAP`), converted per model from logged calls. Oldest dialogue goes first, in steps of four exchanges; then optional context blocks in a fixed order. The receipt records what was cut. See ARCHITECTURE.md, "Input cap".
- The affinity read is sent as plain lines without entry ids.

## Projection on the saved request of 20:19 UTC

Computed from that request's real text with the new functions; no model call.

| Model | Before | After | Cut |
| --- | --- | --- | --- |
| Claude (2.6 chars/token) | 77.0k tokens | 58.4k tokens, 8.4k over the cap | 12 of 19 exchanges; every optional context block |
| Gemini (4.0 chars/token) | 50.0k tokens | 46.9k tokens | 4 of 19 exchanges; no context block |

On Claude the fixed text alone is 41k tokens, so 50k is not reachable without shortening the authored preset, the situational sections or the history; the cap then keeps only four to seven exchanges and the required scene context.

## Not done

- No deploy, no real turn on the new code, so no measured after.
- A `/pov` turn still has its own cache.
- The turn's context still goes uncached every turn. Much of it (the player's developments and history, the cards of a cast that stays for a scene) changes rarely and could be cached with the dialogue.
- No keep-alive for providers with a five-minute cache.

## After the deploy (same day)

- Build `191378775306` went live with the 50,000 cap. Five Sonnet turns on the disposable game: warm turns read 81 to 83% of their input from cache; a faction record edit between two turns read 13,262 tokens and wrote 14,330, where the same kind of edit used to read 0.
- The user then raised the default cap to 65,000 (build `a375d725fedf`), because on Claude the 50,000 cap left a long story only four to seven exchanges of dialogue. One turn on the disposable game confirmed the receipt shows `capTokens` 65000 (175,500 characters at 2.7 characters per token).
- Still unmeasured: the cap cutting a real request. The disposable game's requests are about 91,000 characters, well under the limit.
