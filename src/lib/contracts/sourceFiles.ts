import { z } from 'zod';

const id = z.string().min(1).max(200);
const page = { cursor: z.string().max(16000).optional(), limit: z.number().int().min(1).max(50).default(20) };
export const sourceListArgsSchema = z.object({
  sourceKind: z.enum(['content', 'canonical']).default('content'),
  path: z.string().max(1000).default(''), ...page,
}).strict();
export const sourceSearchArgsSchema = sourceListArgsSchema.omit({ sourceKind: true }).extend({
  sourceKind: z.enum(['content', 'canonical']).default('content'), query: z.string().trim().min(1).max(300),
}).strict();
export const sourceReadArgsSchema = z.object({
  sourceRef: z.string().min(1).max(2000), startLine: z.number().int().min(1).max(1000000).default(1),
  lineCount: z.number().int().min(1).max(200).default(100),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), expectedRevision: z.string().min(1).max(200).optional(),
}).strict();
export const sourceRunReadSchema = sourceReadArgsSchema.extend({ projectId: id, gameId: id.optional(), runId: id,
  startLine: sourceReadArgsSchema.shape.startLine.unwrap().optional(), lineCount: sourceReadArgsSchema.shape.lineCount.unwrap().optional(),
}).strict();

/** External filesystem source folders are retired; historical mount references stay readable as unavailable. */
export const retiredSourceMountMessage = 'External source folders are retired. This source is unavailable.';
export const isRetiredMountSourceRef = (sourceRef: string | null | undefined): boolean =>
  typeof sourceRef === 'string' && sourceRef.startsWith('mount:');
