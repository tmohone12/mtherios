import { describe, expect, it } from 'vitest';
import manifest from '$lib/data/npc-name-profiles.json';
import { givenName, oneLetterApart, takenNames } from './generatedNames';
import { generateLocalNpcName, localNpcCultures, resolveLocalNpcCulture } from './localNpcNames';

const request = { culture: 'Ghiscari', seed: 'fixture:1', taken: takenNames([]) };

describe('local NPC names', () => {
  it('repeats its seeded result and supports short and long Ghiscari forms without inventing a house particle', () => {
    expect(generateLocalNpcName(request)).toBe(generateLocalNpcName({ ...request, culture: 'ghiscari' }));
    const names = Array.from({ length: 64 }, (_, seed) => generateLocalNpcName({ ...request, seed: String(seed) })!);
    expect(names.every(name => /^[A-Z][a-z]+(?: [A-Z][a-z]+)?$/.test(name))).toBe(true);
    expect(names.some(name => /^[A-Z][a-z]{2,3}$/.test(name))).toBe(true);
    expect(names.some(name => /^[A-Z][a-z]{5,}$/.test(name))).toBe(true);
    expect(names.some(name => / /.test(name))).toBe(true);
  });

  it('keeps a supplied family name and avoids the existing names and aliases of the campaign', () => {
    const surname = 'zo Khar-Ghet';
    const first = generateLocalNpcName({ ...request, surname })!;
    expect(first.endsWith(` ${surname}`)).toBe(true);
    const taken = takenNames([{ type: 'character', name: 'Fahr Dominion', aliases: [first] }]);
    const next = generateLocalNpcName({ ...request, surname, taken })!;
    expect(next.endsWith(` ${surname}`)).toBe(true);
    expect(oneLetterApart(givenName(first), givenName(next))).toBe(false);
  });

  it.each(['unknown', 'Essosi', 'Westerosi', 'Stepstones', 'Free Cities', 'Leng', 'constructor'])('does not substitute a profile for %s', culture => {
    expect(generateLocalNpcName({ ...request, culture })).toBeNull();
  });

  it('preserves a supplied YiTish family name in its profile’s order', () => {
    const options = { ...request, culture: 'Yi Ti', surname: 'Chao' };
    const first = generateLocalNpcName(options)!;
    const next = generateLocalNpcName({ ...options, taken: takenNames([{ type: 'character', name: first }]) })!;
    expect(first).toMatch(/^Chao [A-Z][a-z]+$/);
    expect(next).toMatch(/^Chao [A-Z][a-z]+$/);
    expect(oneLetterApart(first.slice(5), next.slice(5))).toBe(false);
  });

  it('keeps regional traditions separate from ancestry and checks each of the nine Free Cities', () => {
    const pairs = {
      Braavos: 'braavosi', Lorath: 'lorathi', Lys: 'lyseni', Myr: 'myrish', Norvos: 'norvoshi',
      Pentos: 'pentoshi', Qohor: 'qohorikhi', Tyrosh: 'tyroshi', Volantis: 'volantene',
      Dragonstone: 'dragonstone', 'Dragonstone Valyrian houses': 'dragonstone-valyrian',
      'Old Blood of Volantis': 'volantene-old-blood', 'Yi Ti': 'yi-tish', 'Northern Leng': 'leng-yitish',
      'Southern Leng': 'lengii', Dorne: 'dornish', 'Old Rhoyne': 'rhoynar',
      'First Men': 'first-men', Andalos: 'andal', 'Asshai’i': 'asshai', 'N’Ghai': 'n-ghai',
    };
    expect(Object.entries(pairs).map(([culture]) => resolveLocalNpcCulture(culture))).toEqual(Object.values(pairs));
    expect(new Set(Object.values(pairs).map(culture => generateLocalNpcName({ ...request, culture }))).size).toBe(Object.keys(pairs).length);
    expect(localNpcCultures).toEqual(Object.keys(manifest.profiles));
    expect(localNpcCultures).toEqual(expect.arrayContaining([
      'north', 'crannogmen', 'northern-mountain-clans', 'free-folk', 'ironborn', 'riverlands', 'vale', 'vale-mountain-clans',
      'westerlands', 'reach', 'stormlands', 'crownlands', 'kings-landing', 'salty-dornish', 'sandy-dornish', 'stony-dornish',
      'astapori', 'yunkish', 'meereenese', 'new-ghiscari', 'valyrian', 'ghiscari', 'dothraki', 'lhazareen',
      'qartheen', 'summer-islander', 'naathi', 'ibbenese', 'sarnori', 'jogos-nhai',
    ]));
  });

  it('uses forms appropriate to distinctive cultures', () => {
    const samples = (culture: string) => Array.from({ length: 32 }, (_, seed) =>
      generateLocalNpcName({ ...request, seed: String(seed), culture })!);
    expect(samples('yi-tish').every(name => name.split(' ').length === 2)).toBe(true);
    expect(samples('dothraki').every(name => name.split(' ').length === 1)).toBe(true);
    expect(samples('valyrian').every(name => name.split(' ').length === 1)).toBe(true);
    expect(samples('qartheen').some(name => name.split(' ').length === 3)).toBe(true);
    expect(samples('lorathi').some(name => /^[^ ]+ [A-Z]['’]/.test(name))).toBe(true);
    expect(samples('myrish').every(name => /^[A-Z][a-z]+(?: [A-Z][a-z]+)?$/.test(name))).toBe(true);
  });

  it.each(Object.entries(manifest.profiles))('generates usable and varied seeded names for %s', (culture, profile) => {
    expect(['observed', 'inferred', 'invented']).toContain(profile.evidence);
    expect(profile.aliases.every(alias => resolveLocalNpcCulture(alias) === culture)).toBe(true);
    const samples = Array.from({ length: 48 }, (_, seed) => generateLocalNpcName({ ...request, culture, seed: String(seed) })!);
    expect(samples.every(name => /^\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,2}$/u.test(name))).toBe(true);
    expect(new Set(samples).size).toBeGreaterThanOrEqual(28);
    const first = generateLocalNpcName({ ...request, culture })!;
    const taken = takenNames([{ type: 'character', name: 'Keeper Odo', aliases: [first] }]);
    const next = generateLocalNpcName({ ...request, culture, taken })!;
    expect(typeof next).toBe('string');
    expect(oneLetterApart(givenName(first), givenName(next))).toBe(false);
  });
});
