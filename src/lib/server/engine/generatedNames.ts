/**
 * Shared name normalization and collision rules used by deterministic local NPC naming
 * (localNpcNames.ts and turn/gmNpcNames.ts). The model-driven name candidates helper is retired.
 */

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

/** Why a candidate breaks the record-based collision rules, or null when it is free to use. */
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
