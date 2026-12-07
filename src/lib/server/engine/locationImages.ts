import { sql } from 'drizzle-orm';
import { readProjectImageStyle } from '$lib/contracts/imageStyle';
import { resolveAgentSettings } from '$lib/contracts/agentTools';
import { getDb } from '$lib/server/db/client';
import { loadLocationLore } from '$lib/server/memory/locationLore';
import { buildLocationPicturePrompt } from '$lib/services/ai/image/locationPrompt';
import { completeDirectImageRequest, reserveDirectImageRequest } from './imageJobs';
import { readAgentDocument } from './agentSettings';
import { configuredImageModel } from './imageRequests';
import { MutationError } from './mutationSafety';

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type LocationPictureRequest = { projectId: string; gameId: string; locationId: string; callId: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** One picture for one place, on an explicit request. The server reads the place; the browser supplies no prompt. */
export async function generateLocationPicture(input: LocationPictureRequest) {
  const receipt = await getDb().transaction(tx => reserveLocationPictureInTransaction(tx, input));
  return { ...await completeDirectImageRequest(receipt), expectedEntityVersion: receipt.expectedEntityVersion, styleRevision: receipt.styleRevision };
}

/** The same guards as a portrait: the game's image switch, a configured image service, its cost limit, and one request at a time. */
export async function reserveLocationPictureInTransaction(tx: Tx, input: LocationPictureRequest) {
  const [project] = await tx.execute(sql`select settings from shelves where id=${input.projectId}`);
  const [game] = await tx.execute(sql`select settings,current_turn from stories where id=${input.gameId} and shelf_id=${input.projectId}`);
  if (!project || !game) throw new MutationError('SCOPE_DENIED', 'Game not found in this project.');
  const settings = resolveAgentSettings(readAgentDocument(project.settings), readAgentDocument(game.settings));
  if (!settings.effective.gmImages) throw new MutationError('IMAGE_DISABLED', 'Image generation is disabled for this game.');
  const [entity] = await tx.execute(sql`select id,name,description,state,status,server_version from entities
    where id=${input.locationId} and story_id=${input.gameId} and type='location' for update`);
  if (!entity || entity.status !== 'active') throw new MutationError('SCOPE_DENIED', 'The location is unavailable for a picture.');
  const [pending] = await tx.execute(sql`select id,payload,status from backend_jobs where project_id=${input.projectId} and story_id=${input.gameId}
    and type='generate_image' and payload->>'kind'='location_picture' and payload->>'locationId'=${input.locationId}
    and status in ('queued','retry','running') limit 1 for update`);
  if (pending) {
    const payload = record(pending.payload);
    if (payload.callId !== input.callId) throw new MutationError('IMAGE_PENDING', 'A picture of this place is already generating.');
    return { isNew: false, jobId: String(pending.id), expectedEntityVersion: Number(payload.expectedEntityVersion), styleRevision: Number(payload.styleRevision) };
  }
  // Containing places and inherited lore come from the same resolver the turn uses; it returns no secret or GM-only lore.
  const lore = await loadLocationLore({ storyId: input.gameId, locationId: input.locationId, atTurn: Number(game.current_turn ?? 0), db: tx });
  const prompt = buildLocationPicturePrompt({
    name: String(entity.name), kind: typeof record(entity.state).locationKind === 'string' ? String(record(entity.state).locationKind) : null,
    description: typeof entity.description === 'string' ? entity.description : null,
    containedIn: lore.chain.filter(place => place.id !== input.locationId).map(place => place.name),
    lore: lore.facts.map(fact => ({ title: fact.title, statement: fact.statement, category: fact.lore.category, inherited: fact.inherited })),
  });
  const style = readProjectImageStyle(project.settings);
  const fullPrompt = style.prompt ? `${prompt}\nProject art style: ${style.prompt}` : prompt;
  if (!fullPrompt.trim() || fullPrompt.length > 8000)
    throw new MutationError('INVALID_IMAGE', 'The saved place description exceeds the image provider limit; shorten the description or art style.');
  const model = await configuredImageModel(tx);
  const expectedEntityVersion = Number(entity.server_version);
  const receipt = await reserveDirectImageRequest(tx, { projectId: input.projectId, storyId: input.gameId,
    dedupeKey: `location-picture:${input.locationId}:${input.callId}`,
    payload: { kind: 'location_picture', locationId: input.locationId, callId: input.callId, expectedEntityVersion,
      prompt: fullPrompt, model, styleRevision: style.revision } });
  return { ...receipt, expectedEntityVersion, styleRevision: style.revision };
}
