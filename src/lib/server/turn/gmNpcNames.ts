import { z } from 'zod';
import { takenNames, type TakenNames } from '$lib/server/engine/generatedNames';
import { generateLocalNpcName, localNpcCultureChoices, resolveLocalNpcCulture } from '$lib/server/engine/localNpcNames';
import type { GmWorldUpdateBlock } from './gmLed';
import { parseJsonFromGeneratedText } from './provider';

const MARKER_PREFIX = /\[\[npc:/i;
const markerPattern = () => /\[\[npc:[1-8]\]\]/g;
const namingRequest = z.object({
  culture: z.string().trim().max(100).refine(culture => resolveLocalNpcCulture(culture) !== undefined),
  surname: z.string().trim().max(50).regex(/^\p{L}+[\p{L}\p{M}'\u2019 -]*$/u).optional(),
}).strict();
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export const GM_NPC_NAME_INSTRUCTION = [
  'Use local naming only for a significant new ASOIAF NPC who needs a name and whose culture is established. A returning character keeps their name even when identified by an alias or a changed role. Preserve any name supplied by the player.',
  'Choose the NPC’s own culture or regional tradition, even when they are visiting another place. Never infer their culture, lineage or house from the scene location. If origin is unknown, keep the contact unnamed or use a descriptive label. If a known culture has no profile, use the evidence you have and do not borrow a different profile.',
  'In the passage, quotes and update, put the same token wherever their full name belongs. Give each new NPC a separate token [[npc:1]] through [[npc:8]]. In characters, include {"name":"[[npc:1]]","description":"who they are","npc_name":{"culture":"myrish"}}. Omit entityId. Set npc_name.surname only when the exact family name is already supplied or established, including any known particle, and do not add it after the token.',
  'Available culture IDs:', localNpcCultureChoices,
].join('\n');

export function hasGmNpcNameMarker(block: GmWorldUpdateBlock): boolean {
  return MARKER_PREFIX.test(block.narration) || MARKER_PREFIX.test(block.body ?? '');
}

export async function resolveGmNpcNames(block: GmWorldUpdateBlock, seed: string, loadTaken: () => Promise<TakenNames>) {
  const invalid = (reason: string) => new Error(`GameMaster NPC naming: ${reason}`);
  if (block.status !== 'declared' || !block.body) throw invalid('the name token requires a complete world update.');
  const raw = record(parseJsonFromGeneratedText(block.body));
  const markers = new Set(block.narration.match(markerPattern()));
  const markedText = `${block.narration}\n${JSON.stringify(raw)}`;
  if (!markers.size || markedText.match(markerPattern())?.some(marker => !markers.has(marker))
    || MARKER_PREFIX.test(markedText.replace(markerPattern(), ''))) {
    throw invalid('every name token must be valid and appear in the passage.');
  }

  const { characters } = { ...record(raw.changes), ...record(raw.update), ...raw };
  const rows = Array.isArray(characters) ? characters.map(record) : [];
  const requests = [...markers].map(marker => {
    const matches = rows.filter(row => row.name === marker);
    const row = matches[0];
    const request = namingRequest.safeParse(row?.npc_name);
    if (matches.length !== 1 || row.entityId !== undefined || typeof row.description !== 'string' || !row.description.trim() || !request.success) {
      throw invalid(`${marker} requires one new character with a description and a supported culture.`);
    }
    return { marker, row, ...request.data };
  });

  const taken = await loadTaken();
  const aliases = (row: Record<string, unknown>) => Array.isArray(row.aliases)
    ? row.aliases.filter((alias): alias is string => typeof alias === 'string') : [];
  const introduced = new Set(requests.map(request => request.row));
  const newAliases = takenNames(requests.map(({ row }) => ({ type: 'character', name: '', aliases: aliases(row) })));
  if ([...newAliases.full].some(alias => taken.full.has(alias))) {
    throw invalid('a new character token reused an established alias.');
  }
  const reserve = (name: string, aliases: string[] = []) => {
    const names = takenNames([{ type: 'character', name, aliases }]);
    names.full.forEach(value => taken.full.add(value));
    names.given.forEach(value => taken.given.add(value));
  };
  for (const row of rows) reserve(typeof row.name === 'string' && !introduced.has(row) ? row.name : '', aliases(row));

  const replacements = new Map<string, string>();
  for (const { marker, row, culture, surname } of requests) {
    const name = generateLocalNpcName({ culture, surname, seed: `${seed}:${marker}`, taken });
    if (!name) throw invalid(`no available ${culture} name was found.`);
    replacements.set(marker, name);
    reserve(name);
    delete row.npc_name;
  }
  const replace = (value: string) => value.replace(markerPattern(), marker => replacements.get(marker)!);
  const narration = replace(block.narration);
  // Names contain letters, spaces and non-JSON punctuation. Substituting the same token in the
  // serialized update also resolves verbatim evidence and cross-references to the new NPC.
  return { block: { ...block, narration, body: replace(JSON.stringify(raw)) }, names: [...replacements.values()] };
}
