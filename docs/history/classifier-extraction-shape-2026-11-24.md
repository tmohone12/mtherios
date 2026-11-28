# Classifier extraction: first answers that fail validation (2026-11-24)

Scope: every `turn.state_extraction` call in `api_call_logs` for the seven days to 2026-11-24, all stories, read only. Live build `a375d725fedf`. The change below was replayed against the logged answers; it had not run on a real turn when this was written.

## What was measured

- 393 first answers, 158 failed validation (40%). Each failure triggers a second "repair" call. 141 repair calls ran.
- Logged provider cost for the week: $1.07 for first answers that passed, $1.17 for first answers that failed and $1.16 for their repairs. About two thirds of extraction spend went on answers that had to be asked twice.
- The repair prompt carries less instruction. In the pairs read by hand, a repair sometimes dropped a whole section the first answer had (an agreement, for example).
- Nearly all failures were the right content under the wrong name or option:

| Slip | Failures |
| --- | --- |
| Timeline event with knowledge claims but no `title` | 64 |
| Story beat written as a bare sentence, or with `name`/`text` instead of `title`/`description` | 58 |
| Due event feedback using `evidence`, `citation`, `status`, `result`, `reason` | about 60 |
| `affinity_reason` empty | 18 |
| Agreement without `action` (a `status` instead), or an unlisted category or secrecy | 21 |
| `eventMemory` as a list, `time_delta` as an object, unlisted character or event status | about 15 |

- Cause: the extraction prompt never stated these shapes. A provider that is not sent the JSON schema (Gemini Flash runs in `json_object` mode) saw the field names only where an instruction happened to mention them, and the knowledge instruction read as "a timeline event is a list of claims".

## The change

- `src/lib/server/turn/extractionShape.ts`: a short "Exact shapes" block in the extraction and repair prompts (about 950 characters), and `repairExtractionAliases`, which corrects the slips above before validation.
- A "realized" or "signal" event without a narration quote is still rejected. An affinity change without a reason is dropped, not invented.

## Replay of the logged first answers through the new parser

| Classifier model | Answers | Valid before | Valid now |
| --- | --- | --- | --- |
| google/gemini-3.8-flash | 147 | 66 | 144 |
| meta/muse-spark-1.3-contributor | 78 | 34 | 75 |
| z-ai/glm-5.3-flash | 148 | 134 | 148 |
| Total | 373 | 234 (63%) | 367 (98%) |

Answers whose log copy was cut short are left out. The replay covers the parser only; the prompt change should lower the number of slips further and is unmeasured.

## Not covered

- Whether the extracted content is correct (wrong person, missed change). This report is about answers that were thrown away, not answers that were wrong.
- 13 calls to glm-5.3-flash failed with "requires more credits, or fewer max_tokens", and two answers hit the 4,096 output token limit.
- The GameMaster's own `<update_world>` block uses a different reader and was not changed.

## After the deploy (same day)

Build `8bfa33cca873` is live. One turn on the disposable game passed; the GameMaster wrote its own update on it, so the Classifier was not called and the change has not yet been seen on a real extraction call. Corrections appear as `shapeFixes` in the call log.
