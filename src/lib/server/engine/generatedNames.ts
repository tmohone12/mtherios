import { z } from 'zod';
import { parseJsonFromGeneratedText } from '$lib/server/turn/provider';

export const nameRequestSchema = z.object({
  count: z.number().int().min(1).max(12),
  intent: z.enum(['character', 'place', 'organization']),
  genre: z.enum(['fantasy', 'science_fiction', 'horror', 'noir']).optional(),
  style: z.string().trim().max(200).optional(),
  culturalBlends: z.array(z.string().trim().min(2).max(50)).max(4).default([]),
  exclude: z.array(z.string().trim().min(2).max(80)).max(20).default([]),
}).strict();

export function parseNameCandidates(raw: string, count: number, exclude: string[]): string[] {
  const value = z.object({ names: z.array(z.string().trim().min(2).max(80)).length(count) }).strict().parse(parseJsonFromGeneratedText(raw));
  const names = value.names;
  const normalized = names.map(name => name.normalize('NFKC').toLocaleLowerCase());
  if (names.some(name => /[\u0000-\u001f\u007f]/.test(name)) || new Set(normalized).size !== names.length || normalized.some(name => exclude.some(blocked => blocked.normalize('NFKC').toLocaleLowerCase() === name))) {
    throw new Error('Name generator returned a duplicate, excluded, or invalid name.');
  }
  return names;
}

/**
 * Naming rules. A narrator left to itself reaches for the setting's famous names and for names the story
 * already uses (a fourth Aegon, another Rhaenys). The name tool therefore checks every candidate against
 * the story's own records before the GameMaster sees it; the rules below are stated to the helper model
 * that proposes names and enforced here whatever it answers.
 */
export const NAME_RULES: readonly string[] = [
  'Never return a name or alias that a record in this story already carries.',
  'A new person never takes a given name that a person in this story already carries, whatever the surname, and never one a letter away from it.',
  'Never return the name of a famous figure of the setting\'s source material or its history, and never a famous name with one letter changed.',
  'Build each name from the sounds and naming customs of the culture asked for, and prefer its rarer forms over its best-known ones.',
  'Make the candidates differ from one another: no two start with the same three letters or end with the same four.',
  'A name is a name only: no title, epithet, rank or explanation, and a surname only when the request asks for full names.',
];

/** Words that stand before a name without being part of it. */
const NAME_TITLES = new Set(['ser', 'sir', 'lord', 'lady', 'king', 'queen', 'prince', 'princess', 'maester', 'septon', 'septa', 'captain', 'commander', 'magister',
  'triarch', 'khal', 'khaleesi', 'archon', 'master', 'mistress', 'brother', 'sister', 'father', 'mother', 'old', 'young', 'the', 'grand', 'high', 'dame', 'doctor', 'dr', 'mr', 'mrs', 'ms']);

export const nameKey = (value: string) => value.normalize('NFKD').replace(/\p{M}+/gu, '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The given name of a person's name: its first word that is not a title. Empty when there is none. */
export function givenName(name: string): string {
  return nameKey(name).split(' ').find(word => word.length >= 2 && !NAME_TITLES.has(word)) ?? '';
}

export interface TakenNames {
  /** Every record name and alias, normalized. */
  full: Set<string>;
  /** Given names that the story's people already carry. */
  given: Set<string>;
}

/** What the story's records already use, from their names and aliases. */
export function takenNames(records: ReadonlyArray<{ type: string; name: string; aliases?: readonly string[] | null }>): TakenNames {
  const full = new Set<string>(), given = new Set<string>();
  for (const record of records) for (const name of [record.name, ...(record.aliases ?? [])]) {
    if (typeof name !== 'string' || !nameKey(name)) continue;
    full.add(nameKey(name));
    if (record.type === 'character' && givenName(name).length >= 3) given.add(givenName(name));
  }
  return { full, given };
}

/** True when two words are the same or one letter apart (one changed, added or dropped). */
export function oneLetterApart(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.length === long.length ? short.slice(i + 1) === long.slice(i + 1) : short.slice(i) === long.slice(i + 1);
}

/** Why a candidate breaks the rules the records can check, or null when it is free to use. */
export function nameRuleProblem(candidate: string, intent: 'character' | 'place' | 'organization', taken: TakenNames, accepted: readonly string[] = []): string | null {
  const key = nameKey(candidate);
  if (key.length < 2 || /[\u0000-\u001f\u007f]/.test(candidate)) return 'not a usable name';
  if (taken.full.has(key)) return 'a record already carries this name';
  const first = intent === 'character' ? givenName(candidate) : key.split(' ')[0];
  if (intent === 'character') {
    if (!first) return 'only a title';
    if (taken.given.has(first)) return `someone in the story is already called ${first}`;
    if (first.length >= 5) for (const used of taken.given) if (oneLetterApart(first, used)) return `one letter from ${used}, whom the story already has`;
  }
  for (const other of accepted) {
    const otherKey = nameKey(other), otherFirst = intent === 'character' ? givenName(other) : otherKey.split(' ')[0];
    if (otherKey === key || otherFirst === first) return 'repeats another candidate';
    if (first.length >= 3 && otherFirst.slice(0, 3) === first.slice(0, 3)) return 'starts like another candidate';
    if (first.length >= 5 && otherFirst.length >= 5 && otherFirst.slice(-4) === first.slice(-4)) return 'ends like another candidate';
  }
  return null;
}

/** How many names the helper model is asked for so that `count` survive the rules. */
export const nameCandidatePoolSize = (count: number) => Math.min(24, count * 2 + 4);

/**
 * The helper model's answer filtered by the rules: up to `count` usable names in the order given, and the
 * ones turned away with the reason. Throws only when the answer cannot be read at all.
 */
export function selectNameCandidates(raw: string, request: { count: number; intent: 'character' | 'place' | 'organization'; exclude: readonly string[] }, taken: TakenNames): { names: string[]; rejected: Array<{ name: string; reason: string }> } {
  const value = z.object({ names: z.array(z.unknown()).min(1).max(48) }).parse(parseJsonFromGeneratedText(raw));
  const excluded = new Set(request.exclude.map(nameKey));
  const names: string[] = [], rejected: Array<{ name: string; reason: string }> = [];
  for (const item of value.names) {
    if (typeof item !== 'string') continue;
    const name = item.replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 80) continue;
    const reason = excluded.has(nameKey(name)) ? 'the request excludes it' : nameRuleProblem(name, request.intent, taken, names);
    if (reason) rejected.push({ name, reason });
    else if (names.length < request.count) names.push(name);
  }
  return { names, rejected };
}
