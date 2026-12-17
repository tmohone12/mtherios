# Keeping the Game Master in context

A busy campaign can run for thousands of turns. The GM needs enough information to answer the next action. The rest of the campaign stays in the library, where a lookup can recover the original evidence.

## Choose what the GM can do

Under **At the game table**, keep **GM-led turns** enabled for a single narrator that can describe the scene and record changes in one reply. Leave **GM investigation** off for routine play if you want predictable request counts. The server still searches campaign records and prepares the scene. Enabled dice and player questions can add follow-ups.

For a campaign that depends on exact past wording, enable both **GM investigation** and **GM Research**. A question such as “What were Mara’s exact words when she accepted the letter at North Quay?” gives the lookup a speaker, object and place. The GM can search for the relevant exchange and then read the passage. Results are evidence for the GM. An NPC can act on them only if that person learned the information.

Automatic lore lookup uses an existing wiki only when it matches the current story version. If it is missing or out of date, the turn continues with database records and the receipt shows why the wiki was skipped. An explicit wiki search can refresh the index.

Use `/pov Mara` for a separate scene. A named viewpoint receives personal beliefs and explicitly learned, shared or witnessed claims. Public events can still affect the scene. A shared name or topic alone cannot bring the player’s private timeline or open threads into that viewpoint. `/pov Continue` can follow the last recorded cutaway. A follow-up search in a compact cutaway can only consult that character’s personal memory. If the name cannot be resolved, the engine skips personal recall. Use a distinct name or registered alias to identify the intended character.

Use **Think** for a private thought. When you ask an NPC a direct question, compact mode leaves those thoughts and memories linked to them out of the automatic search and dialogue. Use **Say** with a question mark or start with “I ask Mara …” to make the intent clear. A GM can still see secrets in authored lore and explicit searches. Check what the character actually learned before treating an answer as established fact.

For an item handoff, name the person and item in a direct action such as “I hand Mara the Sealed Letter.” If one item and one person match, the GM receives the current holder and an example of how to record acceptance. The recipient can refuse. If the prose and inventory disagree, check the turn warnings before repeating the action. A missing or inaccurate evidence quote can prevent the transfer from being saved.

A mention of a promise can remind the GM that it is still open. To mark it fulfilled, broken or otherwise changed, the GM must quote the passage that changed it. The same evidence check applies to lasting changes in trust, relationships, goals and character development. When the GM omits the quote, the turn can save other valid changes and show a warning. Compare any important change with the passage, since a model can still draw the wrong conclusion from a real quote.

A formatting warning can mean the engine recovered a complete world update and applied its valid parts. If the reply is unreadable or cut short, a configured classifier can process the passage separately. Without that fallback, check the saved state before continuing.

Keep permanent instructions short. A custom narrative preset and pinned material still take space. Put detailed rules in situational sections with a clear trigger, such as “During combat”. Put the world’s history in the campaign records. Avoid pinning an entire chronicle.

## Read a turn receipt

Open **Memory → Last turn** after play. Older turns and classic mode can have a different breakdown.

| Reading | What it means |
| --- | --- |
| Planned GM input | Estimated input assembled before generation, with room reserved for the action, tools and response format. |
| First GM request | Token estimate from the serialized first request. The server aims for at most 8,000 input tokens in ordinary compact play. A quiet exchange often needs fewer. |
| GM input | Combined input across completed GM requests. The app prefers the provider’s token counts when available. A tilde marks an estimate. |
| Read from cache | Input the provider says it reused. It is already part of total input. |
| Reported GM cost | Amount the provider reported for those requests. An absent cost means the provider did not supply a complete amount. |

A request for a missing passage or a roll can resend the briefing. Compare the first request with the combined input before changing memory settings. The GM counter excludes separate specialist calls, background jobs and image generation. Check the provider’s billing records for the total charge.

If the first request is over target, check custom instructions, pinned entries and unusually large character records. The engine preserves player input, required physical state and due consequences. A model with insufficient room for those and its reply can reject the turn. For a smaller model, the server reduces the input target to leave space for the answer and the world update. The scene budget is a separate control.

If a detail is missing, first check the character’s name, aliases, current location, ownership and the original entry. A relationship can make a chapter relevant without moving a character into the scene. A private belief can be wrong. Record corrections against the original source so that old summaries cannot override the correction.

## Use the server settings

The default is `MYTHENGINE_CONTEXT_MODE=compact`. A smaller positive `MTHERIOS_TURN_INPUT_TOKEN_CAP` lowers the planning target. Leave it blank for the default. To compare the previous briefing strategy, set `MYTHENGINE_CONTEXT_MODE=classic` and restart the app. Both modes use the same campaign. No reimport, resummarization or vector rebuild is needed.

Before updating a server, back up the library and database and let active turns finish. This release adds [one PostgreSQL index](../../drizzle/0067_transcript_revisions.sql) for corrections. The first migration can take longer on large databases. The repository’s [VPS entrypoint](../../deploy/vps/start.sh) runs migrations at startup. On an existing Compose deployment, keep the same project name, environment file and volumes. Rebuild the app image for code updates. Recreate the app service to pick up environment changes. A plain container restart reuses the old environment.

For a manual Node deployment, use `npm run backend:migrate` and `npm run build` before starting the updated server. Changing the context mode leaves the index and campaign intact.

See the [architecture](../../ARCHITECTURE.md#compact-game-master-context) and [comparison report](../history/2026-12-17-gm-continuity.md) for the selection rules, reproducible tests and limits.
