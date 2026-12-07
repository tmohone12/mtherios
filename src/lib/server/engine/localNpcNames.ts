import manifest from '$lib/data/npc-name-profiles.json';
import { agentRunHash } from './agentRunHash';
import { givenName, nameKey, oneLetterApart, type TakenNames } from './generatedNames';

type Fragments = readonly (readonly string[])[];
type Form = 'given' | 'longGiven' | 'byname' | 'longByname' | 'triple';
interface NameProfile {
  area: string;
  aliases: readonly string[];
  given: Fragments;
  longGiven?: Fragments;
  byname?: Fragments;
  tail?: Fragments;
  forms?: Partial<Record<Form, number>>;
  familyFirst?: boolean;
}

const profiles: Readonly<Record<string, NameProfile>> = manifest.profiles;
export const localNpcCultures = Object.keys(profiles);

const cultureKey = (value: string) => value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
const cultureIds = new Map<string, string>();
const regionIds = new Map<string, string[]>();
for (const [id, profile] of Object.entries(profiles)) {
  const region = regionIds.get(profile.area) ?? [];
  region.push(id);
  regionIds.set(profile.area, region);
  for (const alias of [id, ...profile.aliases]) {
    const key = cultureKey(alias);
    const previous = cultureIds.get(key);
    if (previous && previous !== id) throw new Error(`NPC naming label "${alias}" is shared by ${previous} and ${id}.`);
    cultureIds.set(key, id);
  }
}

export const localNpcCultureChoices = [...regionIds].map(([area, ids]) => `${area}: ${ids.join(', ')}`).join('\n');

export function resolveLocalNpcCulture(culture: string): string | undefined {
  return cultureIds.get(cultureKey(culture));
}

const defaultForms = { given: 1 } as const;

/** Pick one repeatable name with the requested culture's own sounds and naming patterns. */
export function generateLocalNpcName(input: { culture: string; surname?: string; seed: string; taken: TakenNames }): string | null {
  const culture = resolveLocalNpcCulture(input.culture);
  if (!culture) return null;
  const profile = profiles[culture];
  let draw = 0;
  const random = () => Number.parseInt(agentRunHash([input.seed, culture, draw++]).slice(0, 8), 16) / 0x100000000;
  const compose = (fragments: Fragments) => fragments.reduce((name, group) => {
    const fragment = group[Math.floor(random() * group.length)];
    const repeatedVowel = /^[aeiou]/.test(fragment) && name.endsWith(fragment[0]);
    return name + (repeatedVowel ? fragment.slice(1) : fragment);
  }, '');
  const pickForm = (): Form => {
    const choices = Object.entries(profile.forms ?? defaultForms) as [Form, number][];
    const total = choices.reduce((sum, [, weight]) => sum + weight, 0);
    let remaining = random() * total;
    for (const [form, weight] of choices) {
      remaining -= weight;
      if (remaining < 0) return form;
    }
    throw new Error('Invalid NPC name profile weights.');
  };
  const knownGiven = [...input.taken.given];
  if (profile.familyFirst && input.surname) {
    // The story's default index reads given names first. Also check the personal name of anyone
    // already using this family-first form, including NPCs introduced together in this reply.
    const prefix = `${nameKey(input.surname)} `;
    for (const name of input.taken.full) if (name.startsWith(prefix)) knownGiven.push(givenName(name.slice(prefix.length)));
  }
  for (let attempt = 0; attempt < 128; attempt++) {
    const form = pickForm();
    const given = compose(form === 'longGiven' || form === 'longByname' ? profile.longGiven ?? profile.given : profile.given);
    const normalizedGiven = givenName(given);
    if (!normalizedGiven || knownGiven.some(used => oneLetterApart(normalizedGiven, used))) continue;
    let name = given;
    if (input.surname) name = profile.familyFirst ? `${input.surname} ${given}` : `${given} ${input.surname}`;
    else if (profile.byname && (form === 'byname' || form === 'longByname' || form === 'triple')) {
      name += ` ${compose(profile.byname)}`;
      if (profile.tail && form === 'triple') name += ` ${compose(profile.tail)}`;
    }
    if (!input.taken.full.has(nameKey(name))) return name;
  }
  return null;
}
