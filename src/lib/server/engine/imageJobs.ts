import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '$lib/server/db/client';
import { getAgentSettings } from './agentSettings';
import { findImageAssetForJob, selectContentCover } from './imageAssets';
import { MutationError } from './mutationSafety';
import { recordManualStoryImageCard, recordStoryImageCard } from './storyImageCards';
import { patchWorldRecord } from './worldRecords';

const imageJobPayload = z.object({
  kind: z.enum(['automatic_cover', 'explicit_cover', 'gm_chat', 'assistant_chat', 'manual_scene', 'character_portrait', 'location_picture']),
  execution: z.literal('api').optional(),
  prompt: z.string().trim().min(1).max(8000),
  sceneContext: z.unknown().optional(),
  sceneStyle: z.string().max(800).optional(),
  scenePromptPrepared: z.boolean().optional(),
  itemId: z.string().min(1).max(200).optional(),
  expectedCoverRevision: z.number().int().min(0).optional(),
  styleRevision: z.number().int().min(0).default(0),
  model: z.string().min(1).max(200).optional(),
  characterId: z.string().min(1).max(200).optional(),
  locationId: z.string().min(1).max(200).optional(),
  expectedEntityVersion: z.number().int().nonnegative().optional(),
  callId: z.string().min(1).max(200).optional(),
  origin: z.object({ role: z.enum(['gm', 'assistant']), runId: z.string().min(1).max(200), callId: z.string().min(1).max(200), conversationId: z.string().min(1).max(200).optional() }).strict().optional(),
  browserOrigin: z.object({ clientTurnId: z.string().min(1).max(200), callId: z.string().min(1).max(200) }).strict().optional(),
}).strict();

/** Resume attachment of a legacy asset stored before the switch to Dreamina. Never submit new work. */
export async function processImageJob(job: { id: string; projectId: string; storyId: string | null; payload: Record<string, unknown> }) {
  const payload = imageJobPayload.parse(job.payload);
  const scope = { projectId: job.projectId, ...(job.storyId ? { gameId: job.storyId } : {}) };
  const settings = await getAgentSettings(scope);
  const gate = payload.kind === 'automatic_cover' ? settings.effective.automaticCovers
    : payload.kind === 'assistant_chat' ? settings.effective.assistantImages : settings.effective.gmImages;
  if (!gate) throw new MutationError('IMAGE_DISABLED', 'Image generation is disabled for this project or chat.');
  const isCover = payload.kind === 'automatic_cover' || payload.kind === 'explicit_cover';
  if (isCover && (!payload.itemId || payload.expectedCoverRevision === undefined)) throw new MutationError('INVALID_IMAGE', 'Cover jobs require a document and expected cover revision.');
  const asset = await findImageAssetForJob(scope, job.id);
  if (!asset) throw new MutationError('IMAGE_DISABLED', 'This older request has no saved artwork. Review a new Dreamina quote in the journal.');
  const isPortrait = payload.kind === 'character_portrait';
  const isLocationPicture = payload.kind === 'location_picture';
  let portraitAlreadyApplied = false;
  let locationPictureAlreadyApplied = false;
  if (isLocationPicture) {
    // A place may be GM-only: its picture is shown only where the place itself is shown.
    if (!job.storyId || !payload.locationId || payload.expectedEntityVersion === undefined) throw new MutationError('INVALID_IMAGE', 'Location picture jobs require a location and expected revision.');
    const [location] = await getDb().execute(sql`select e.server_version,e.status,e.state from entities e join stories s on s.id=e.story_id
      where e.id=${payload.locationId} and e.story_id=${job.storyId} and e.type='location' and s.shelf_id=${job.projectId}`);
    if (!location || location.status !== 'active') throw new MutationError('SCOPE_DENIED', 'The location is unavailable.');
    const assetUrl = `/api/assets/${asset.id}?projectId=${encodeURIComponent(job.projectId)}&gameId=${encodeURIComponent(job.storyId)}`;
    locationPictureAlreadyApplied = Boolean(assetUrl && Number(location.server_version) > payload.expectedEntityVersion &&
      location.state && typeof location.state === 'object' && !Array.isArray(location.state) && (location.state as Record<string, unknown>).picture === assetUrl);
    if (Number(location.server_version) !== payload.expectedEntityVersion && !locationPictureAlreadyApplied)
      throw new MutationError('REVISION_CONFLICT', 'The location changed before its picture was generated. Request a new picture.');
  }
  if (isPortrait) {
    if (!job.storyId || !payload.characterId || payload.expectedEntityVersion === undefined) throw new MutationError('INVALID_IMAGE', 'Portrait jobs require a character and expected revision.');
    const [character] = await getDb().execute(sql`select e.server_version,e.visibility,e.state from entities e join stories s on s.id=e.story_id
      where e.id=${payload.characterId} and e.story_id=${job.storyId} and e.type='character' and s.shelf_id=${job.projectId}`);
    if (!character || !['public', 'player_known'].includes(String(character.visibility))) throw new MutationError('SCOPE_DENIED', 'The portrait character is unavailable.');
    const assetUrl = `/api/assets/${asset.id}?projectId=${encodeURIComponent(job.projectId)}&gameId=${encodeURIComponent(job.storyId)}`;
    portraitAlreadyApplied = Boolean(assetUrl && Number(character.server_version) > payload.expectedEntityVersion &&
      character.state && typeof character.state === 'object' && !Array.isArray(character.state) && (character.state as Record<string, unknown>).portrait === assetUrl);
    if (Number(character.server_version) !== payload.expectedEntityVersion && !portraitAlreadyApplied)
      throw new MutationError('REVISION_CONFLICT', 'The character changed before portrait generation. Request a new portrait.');
  }
  if (payload.kind === 'manual_scene') {
    if (!job.storyId || !payload.browserOrigin) throw new MutationError('INVALID_IMAGE', 'Scene jobs require a game turn origin.');
    const [turn] = await getDb().execute(sql`select id from story_entries where story_id=${job.storyId} and type='user_action' and metadata->>'clientTurnId'=${payload.browserOrigin.clientTurnId} limit 1`);
    if (!turn) return { applied: false, reason: 'turn_unavailable' };
  }
  let coverAlreadyApplied = false;
  if (isCover) {
    const [item] = await getDb().execute(sql`select cover_revision,cover_asset_id from content_items where id=${payload.itemId!} and project_id=${job.projectId} and game_id is not distinct from ${job.storyId} and deleted_at is null`);
    if (!item) return { applied: false, reason: 'document_unavailable' };
    coverAlreadyApplied = Boolean(item.cover_asset_id === asset.id && Number(item.cover_revision) === payload.expectedCoverRevision! + 1);
    if (Number(item.cover_revision) !== payload.expectedCoverRevision && !coverAlreadyApplied) return { applied: false, reason: 'cover_changed' };
  }
  let applied = false;
  let reason: string | null = null;
  const assetUrl = asset.visibility === 'public' ? `/api/assets/${asset.id}?projectId=${encodeURIComponent(job.projectId)}${job.storyId ? `&gameId=${encodeURIComponent(job.storyId)}` : ''}` : null;
  if (isCover) {
    if (coverAlreadyApplied) applied = true;
    else {
      try {
        await selectContentCover({ ...scope, itemId: payload.itemId!, assetId: asset.id, expectedCoverRevision: payload.expectedCoverRevision!, origin: payload.origin });
        applied = true;
      } catch (error) {
        if (!(error instanceof MutationError) || !['REVISION_CONFLICT', 'SCOPE_DENIED', 'IMAGE_CANCELLED'].includes(error.code)) throw error;
        reason = error.code === 'IMAGE_CANCELLED' ? 'run_stopped' : 'cover_changed';
      }
    }
  }
  if (isPortrait && assetUrl) {
    if (portraitAlreadyApplied) applied = true;
    else {
      try {
        await patchWorldRecord(job.storyId!, 'characters', payload.characterId!, {
          updates: { state: { portrait: assetUrl } }, expectedVersion: payload.expectedEntityVersion!,
          jsonMode: 'merge', reason: 'Generated character portrait',
        }, { role: 'client', id: `image-job:${job.id}` });
        applied = true;
      } catch (error) {
        if (!(error instanceof MutationError) || error.code !== 'REVISION_CONFLICT') throw error;
        reason = 'character_changed';
      }
    }
  }
  if (isLocationPicture && assetUrl) {
    if (locationPictureAlreadyApplied) applied = true;
    else {
      try {
        await patchWorldRecord(job.storyId!, 'locations', payload.locationId!, {
          updates: { state: { picture: assetUrl } }, expectedVersion: payload.expectedEntityVersion!,
          jsonMode: 'merge', reason: 'Generated location picture',
        }, { role: 'client', id: `image-job:${job.id}` });
        applied = true;
      } catch (error) {
        if (!(error instanceof MutationError) || error.code !== 'REVISION_CONFLICT') throw error;
        reason = 'location_changed';
      }
    }
  }
  const result = { assetId: asset.id, applied, ...(reason ? { reason } : {}),
    ...(assetUrl ? { url: assetUrl } : {}) };
  await getDb().execute(sql`update backend_jobs set metadata=metadata || jsonb_build_object('imageResult',${JSON.stringify(result)}::jsonb) where id=${job.id} and project_id=${job.projectId}`);
  if (payload.origin?.role === 'gm' && job.storyId && asset.visibility === 'public' && (payload.kind === 'gm_chat' || payload.kind === 'explicit_cover'))
    await recordStoryImageCard({ projectId: job.projectId, gameId: job.storyId, jobId: job.id,
      runId: payload.origin.runId, callId: payload.origin.callId,
      tool: payload.kind === 'gm_chat' ? 'generateImage' : 'generateFileImage', assetId: asset.id, applied });
  if (payload.kind === 'manual_scene' && payload.browserOrigin && job.storyId && asset.visibility === 'public')
    await recordManualStoryImageCard({ projectId: job.projectId, gameId: job.storyId, clientTurnId: payload.browserOrigin.clientTurnId,
      callId: payload.browserOrigin.callId, assetId: asset.id });
  return result;
}
