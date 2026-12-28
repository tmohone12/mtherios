# Scene evidence and character libraries

The server can give the GM a short, sourced account for each speaker and give extraction the values that existed before a turn. The feature also accepts optional, explicitly reviewed definitions and proof links. A campaign works without either. The [architecture](../../ARCHITECTURE.md#scene-evidence) describes the read and write paths.

## Set a race and cultures in Lore

1. Open the story, choose **Lore**, then **Races & cultures** under **World**. On a phone, use the category selector at the top. You can also open **Characters**, choose a person and follow **Races & cultures** below their name.
2. Pick the character. If the list of options is empty, use **+** next to Race or Bloodline, or **Create culture**. Give the option a name and save it. You can also use **New** in **Story library** to build options without selecting anyone.
3. Choose a **Race** and optionally a **Bloodline**. A preset fills both fields. Either can be changed or left unassigned. **Add culture** adds another influence. Choose **Upbringing**, **Household**, **Adopted**, or **Unspecified** for each one.
4. Choose **Save character**. Reopen the character to see the saved choices. To clear a race or bloodline, choose **Unassigned**. Remove a culture with its × button. Save the character again.

Saving a definition changes the choices for the whole story. Saving a character applies the choices to that person. Discarding a character draft leaves any shared definitions you already saved in the library. The same screen works for the player and visible active NPCs.

### Use a custom or the example library

Choose **Review examples** in an empty library, or **Import definitions → Preview examples**. You can also choose your own XML file. Read the proposed names, presets and notes, then choose **Add to story**. The bundled [example](../../evals/scene/Character-Definitions.xml) contributes two races, a bloodline, three cultures, one preset and three other shared definitions. Its four example people, assignments and private notes stay out. Importing matching definitions again leaves them unchanged. A conflicting ID or name stops the import.

In **Story library**, open a race, culture or bloodline to rename it or add a note for a scene. For example, tag a note with `oath, wedding` and describe whose presence counts as a witness. A child culture can inherit notes, override a specific custom and restore the parent version later. The GM can use up to two relevant notes. The character still has a choice. Changing these options leaves appearance, items, relationships, powers, religion and language skills alone.

For dated or private assignments, use **Personal lore → Background**. This also lets you edit a protected field without losing a character’s exceptions. The Lore pages share the selected character. On a phone, change pages with **Category** at the top.

## Set religion and observance

1. Open **Lore → Religion**. Select a character. Choose **Create religion**, or choose **New religion** under **Religions** to build the shared library first.
2. Name the faith. Use **Add note** for a rite or taboo, tag it with scene topics such as `dawn, shrine`, then choose **Save religion**. Changes to the shared definition apply to everyone who uses it.
3. In **Characters**, choose **Add record** if needed. Select the faith and status, check visibility and enter what this person does or believes. New records default to **Character only**. Choose **Save character**.
4. A person can attend a public rite and privately doubt it. Save **Participation only** with **Public** visibility and a separate **Doubt** record with **Character only** visibility. For a conversion, expand **Story positions**, end the earlier record and start the next at the change. **Record as unknown** leaves the faith and practice unspecified.

## Manage relationships

1. Choose **Lore → Relationships**, pick a person and choose **New relationship**. Select the relationship and both sides. Read the sentence below the fields to check direction. You can swap the two people.
2. Choose **Author fact** to set a fact yourself, even before the first turn. Use **Other** with a note for a custom connection. To cite something that happened, choose **Story evidence → Choose passage**, find the narration, select a supporting record if applicable and highlight the relevant text. Check **Exact quote** and choose **Use quote**.
3. Set **Who knows?**. Select everyone who may use the information. **Add both people** includes the two participants. Even a public link has an explicit audience. Check the story positions, then choose **Save relationship**.
4. **Current** shows ongoing links. Expand a family connection to see how it follows from the supporting relationships. Edit the underlying links to change it. **End** moves a link into **Past** and preserves its earlier history. **Revoke** corrects a mistake across the timeline while leaving the original narration intact. **Review** shows source issues and records that need a decision.

## Give someone an exception or preview their background

Open **Lore → Personal lore**. In **Notes**, add a personal note and its topics, or switch off one shared custom for this person. Another character can still follow it. In **Background**, set races, bloodlines, culture roles, languages and house traditions with visibility and dates. Use **Save personal lore** to keep changes.

In **Preview**, pick the character or **Public**, a story position and scene topics. **Preview details** shows eligible details and up to two relevant notes, including draft edits. It costs no model call and does not save or advance the story. The GM receives a selection for the actual exchange. Private details are for the character’s own context. An author with access to Lore can read them.

Position 0 is the beginning. An end position is the first transcript position where the record no longer applies. If another tab changes your story, review your draft before saving again. Reload the changed records before reapplying any conflicting edits. You can do all of the above in Lore. The remaining sections cover server setup, bulk operations and diagnostics.

## When an action refers to someone indirectly

For an action such as “I follow her” or “I dismount my dragon,” the server checks visible participants in recent same-scene narration. A unique first name can identify a character without a stored presence flag. A mention does not grant knowledge or establish a private conversation.

When several candidates remain, the enabled Decisions service can make one additional `turn.context_route` request before the narrator prompt is assembled. It receives the action, a short public scene excerpt and candidate names. Low confidence, an unavailable service or an invalid answer keeps the local candidates. Inspection does not call the router. Distinguish selection from delivery: inspect the turn receipt, not just the cached system message.

## Enable and roll back

1. Back up the local PostgreSQL database and verify the dump with `pg_restore --list`. A copy of `data/` alone cannot recover a campaign.
2. Build the checkout with `npm run build`. Apply [0071](../../drizzle/0071_scene_evidence.sql) with `npm run backend:migrate`.
3. Put one line, `MYTHENGINE_SCENE_EVIDENCE=1`, in the server's ignored `.env.local`. A value set in the launching process takes precedence. A new install without the switch uses the original path.
4. Wait for queued and running agent turns to finish, restart `node server.js`, check `/api/health` and `/api/app/status`, then test on a disposable campaign. On a PC using the supplied launcher, check the configured URL and `data/logs/app.pid`.

For rollback set the same switch to `0` and restart between turns. Let existing jobs finish. Jobs for a scoped narration retain their original source checks. The two private tables may remain. Switching off does not reverse a committed story edit. Use the normal rewrite command to undo a turn. If an older application build is needed, drain scoped jobs first, retain the dump, and restore the previous build folder. Keep PostgreSQL backups for approved XML and annotations. A browser or IndexedDB snapshot alone is insufficient.

## Check individual example profiles from the host

Use the CLI on the host at the direct IPv4 loopback URL. A browser or a forwarded connection cannot run these private author commands. They do not put XML into the shared command log. Paths below are relative to the repository root. In PowerShell assign `$story` to the exact `story` parameter of the open game URL. Confirm it with `node scripts/app-engine.mjs status --story $story --json` and use the URL printed by your server if it differs.

```powershell
$url = 'http://127.0.0.1:5174'
$xml = Get-Content -LiteralPath 'evals/scene/Character-Definitions.xml' -Raw -Encoding UTF8
$dir = 'data/scene-review'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
@{ xml=$xml; exampleId='fixture.court_envoy'; topics=@('oath','ritual'); position=709 } |
  ConvertTo-Json -Depth 16 | Set-Content -LiteralPath "$dir/preview.json" -Encoding UTF8
node scripts/app-engine.mjs command --url $url --story $story --command scene.profiles.validate --args-file "$dir/preview.json" --json
```

The response includes the build hash and effective cues with their origin. Without `actorId` this is the public view. To inspect what the envoy can use, set `actorId` to `fixture.court_envoy` as well. For a proposed real mapping use `binding` in place of `exampleId`. The XML in [the fixture](../../evals/scene/Character-Definitions.xml) is an example. Validation never installs it.

## Review before importing

Start with your own library. Preserve the original source separately. The XML root needs version `1`, a namespace and `mode="library"`. Remove the entire examples section from a production library. These commands do not modify the ordinary lore importer or a character's appearance.

```xml
<characterLibrary version="1" namespace="river_court" mode="library">
  <definitions>
    <culture id="culture.river" label="River court">
      <cue id="witness" topics="oath ritual">A public oath may need a witness.</cue>
    </culture>
    <culture id="culture.ferry" label="Ferry household" extends="culture.river">
      <cue id="witness" topics="oath ritual">A boatman can witness an oath across the river.</cue>
    </culture>
  </definitions>
</characterLibrary>
```

- Definitions support `ancestry`, `bloodline`, `profile`, `culture`, `religion`, `houseTradition` and `language`. A preset expands to two separate ancestry and bloodline references. A language skill confers neither. Inheritance stays within a kind. A child replaces the parent cue of the same ID once. Personal suppression names the effective definition and cue, for example `{"ref":"culture.ferry","cue":"witness"}`.
- A reviewed binding has an exact `entityId`, `reviewed: true` and `refs`. Culture roles include `upbringing`, `household` and `adopted`. Record public observance and private adherence separately. Religion supports `unknown`, `participant`, `adherent`, `doubt`, `converted` and `former`. Unknown has no reference. Private observance is holder-only. An office, a rite, a surname and a person's powers each need their own evidence.
- Reference and personal cue intervals use entry positions from `from` inclusive to `until` exclusive. Optional `visibility` is `public` or `holder_only`. `personal` cues take precedence when relevant. For binding validation and limits see [profiles.ts](../../src/lib/server/scene/profiles.ts).
- Run `scene.characters.audit` with `{"dryRun":true}` first. It returns the story revision and review issues with record handles. Check aliases, knowledge, wardrobe, goals, rites and mappings against the originals. The audit never fixes a story. Back up the affected records before approving a change.

A save request can be built locally from a separate library file. Replace the story-specific values with reviewed IDs. Check the current server revision again before sending.

```powershell
@{dryRun=$true} | ConvertTo-Json | Set-Content "$dir/audit.json" -Encoding UTF8
$audit = node scripts/app-engine.mjs command --url $url --story $story --command scene.characters.audit --args-file "$dir/audit.json" --json | ConvertFrom-Json
$audit.result.issues
$revision = $audit.result.revision
$binding = @{
  entityId=$characterId
  reviewed=$true
  refs=@(@{kind='culture'; ref='culture.ferry'; role='household'}, @{kind='religion';status='unknown'})
}
@{ expectedRevision=$revision; xml=(Get-Content "$dir/approved.xml" -Raw -Encoding UTF8); bindings=@($binding) } |
  ConvertTo-Json -Depth 16 | Set-Content "$dir/approved.json" -Encoding UTF8
```

After reviewing the complete proposed list, submit `node scripts/app-engine.mjs command --url $url --story $story --command scene.library.save --args-file "$dir/approved.json" --json`. The first save needs XML. Later requests can omit the XML, bindings or links to preserve those values. An explicit empty list clears that entire list. The server checks all inputs before storing a new revision. A failed build, stale revision, duplicate ID, ambiguous assignment or unverifiable annotation leaves the last good revision in place.

## Supply a proof path

Each item in `links` names one direct fact. This synthetic example requires a committed event and the quoted narration in the target story. The server binds the campaign and recorded revision. When resubmitting an unchanged annotation keep its ID and original revision. To amend it, omit the old recorded revision. Do not assign a past revision to a new fact.

```json
{
  "id": "jade",
  "sourceId": "aureon",
  "targetId": "aruaria",
  "predicate": "spouse",
  "fromPosition": 707,
  "status": "active",
  "visibility": "audience",
  "audienceIds": ["aureon", "aruaria", "mhea"],
  "evidence": {
    "kind": "event",
    "id": "cup",
    "entryId": "feast_707",
    "quote": "Aureon married Aruaria by jade cup."
  },
  "topics": ["wedding", "marriage"]
}
```

Use the exact quote in unmodified narration. A repeated passage requires `evidence.start` in UTF-16 units. A public record still needs an explicit audience for the query. Use `closed` with an exclusive `untilPosition` for a true historical link, or `revoked` for a withdrawn proof. A kinship query uses the intersection of all supporting audiences at the requested position. No new in-law row is written.

A treaty uses separate `party` and `beneficiary` edges to an agreement, and `covers` from that agreement to a place. Include an exact `clause` where only part of the agreement is relevant. Keep ship restrictions, truce dates and ports in the approved terms. See [the link schema](../../src/lib/server/scene/graphRecords.ts) and [the institutional example](../../src/lib/server/scene/graph.test.ts). An official or clerk needs separate evidence of receipt.

## Inspect and repeat

Use `command --command` with `--args-file` as above for each command.

| Command | JSON arguments | What a successful result means |
| --- | --- | --- |
| `scene.graph.rebuild` | `{"revision":34}` | Two independent projections of the current revision have the same edge hash. Review counts cover records lacking adequate proof. |
| `scene.context.explain` | `{"entryId":"narration_…","actorId":"aruaria"}` | The saved turn selected that actor. The response contains the selection reason, size, path budget, exclusions and source offsets still allowed today. |
| `scene.characters.audit` | `{"dryRun":true}` | Review suggestions only. A current story revision is returned even when there are no issues. |

A past world revision requires restoring its backup in an isolated workspace. The current graph can answer earlier **positions** for supported intervals. A historical approval, imported story or paraphrased chapter cannot stand in for missing source evidence.

Run `npm run eval:scene -- --fixture jade-cup --packets` for an offline replay and synthetic serialized requests under `.codex-run/scene/`. Run `npm run eval:scene:db -- --built` after building to test migrations, real writes and a compiled HTTP turn against a temporary PostgreSQL container. It uses an installed Docker image and local scripted model responses. `--live` on the first command is optional, uses the saved NanoGPT GLM 5.3 Flash classifier profile and can cost money. It sends only the synthetic comparisons. Do not run it for routine tests.
