import type { RequestHandler } from './$types';
import { readImageAsset } from '$lib/server/engine/imageAssets';
import { MutationError } from '$lib/server/engine/mutationSafety';

// A refusal must never be remembered, or a picture that later becomes readable would stay missing.
const refused = (message: string, status: number) => new Response(message, { status, headers: { 'Cache-Control': 'no-store' } });

export const GET: RequestHandler = async ({ params, url }) => {
  const projectId = url.searchParams.get('projectId') ?? '';
  const gameId = url.searchParams.get('gameId') ?? undefined;
  if (!projectId || projectId.length > 200 || (gameId && gameId.length > 200) || params.assetId.length > 200)
    return refused('Invalid image scope.', 400);
  try {
    const { asset, bytes } = await readImageAsset({ projectId, gameId, assetId: params.assetId });
    if (asset.visibility !== 'public') return refused('Image not found.', 404);
    return new Response(Buffer.from(bytes), {
      headers: {
        'Content-Type': asset.media_type,
        'Content-Length': String(asset.byte_size),
        // An asset id names one stored file: written once under a new id, never rewritten, and checked against its
        // recorded hash on every read (imageAssets.ts). The browser keeps it instead of downloading the full image
        // each time a sheet opens. `private` keeps it out of any shared cache between the server and the device.
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (error instanceof MutationError) return refused('Image not found.', 404);
    throw error;
  }
};
