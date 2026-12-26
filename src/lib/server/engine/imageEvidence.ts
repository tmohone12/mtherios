import { sql } from 'drizzle-orm';
import type { DreaminaEntity } from '$lib/contracts/dreamina';
import { getDb } from '$lib/server/db/client';
import { loadLocationLore } from '$lib/server/memory/locationLore';
import { playerTranscriptCondition } from '$lib/server/memory/retrieval';

export function plainArtText(value: string) {
	return !/(?:\w{1,16}:\/\/|\bdata:|\bapi[ _-]?key\b|authorization:|\bbearer\s+\S+|\bsk-[\w-]{12,}|\u0000)/i.test(value);
}

export function fit(text: string, budget: number) {
	const clean = text.trim().replace(/\s+/g, ' ');
	if (clean.length <= budget) return clean;
	return clean.slice(0, budget + 1).replace(/\S+$/, '').trimEnd();
}

const gesture = /\b(?:lung|reach|turn|lean|grip|rais|lift|catch|stretch|crouch|kneel|fold|sweep|swing|step|run|leap|fall|draw|clutch|hover|curl|twist|spread|brace|bend|gaze|stare|hold|press|slam|pull|push|grasp|spin|stand)\w*\b|\b(?:stood|fell|held|caught|knelt|drew|ran|bent)\b/i;
const surface = /\b(?:glow|shadow|light|torch|flame|sun|moon|mist|fog|rain|snow|water|glass|stone|wood|steel|silk|gold|silver|crimson|blue|red|green|wing|eye|hand|face|scale)\w*\b/i;
const noise = /\b(?:GM|OOC|secret|hidden|private|system|instructions?|prompt|ignore previous|inventory|supplies|schedule|plans?|planned|rations|travel time|tomorrow|said|asked|replied|whispered|shouted|told|says|replies|asks|HP|XP|HUD|MP|initiative|roll|turn \d+|day \d+)\b|https?:|\d+:\d+|\d+[/\-]\d+|[<>={}“”"|]/i;

// Cut off the entire note section before removing brackets or ranking any sentence.
function publicPrefix(text: string) {
	return text.replace(/\\n/g, '\n')
		.split(/\[\s*(?:gm|ooc|hidden|secret|private|system)/i, 1)[0]
		.split(/\(?\*{0,2}\b(?:gm|ooc)\b/i, 1)[0]
		.split(/\(?\*{0,2}\b(?:hidden|secret|private|system)\b(?:[ -]only)?(?:[ -]notes?)?\*{0,2}\s*[:)—–-]/i, 1)[0]
		.split(/^[ #*	]*(?:gm|ooc|hidden|secret|private|system)\b/im, 1)[0];
}

const calendar = /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? +\d{1,2})\b/i;
const transition = /,? (?:and )?(?:then|(?:(?:a|one|two|three|several|\d+) )?(?:moments?|minutes?|hours?|days?|weeks?|months?|years?) later)\b,? */i;

/** Keep visual clauses, not dialogue, UI or the prose surrounding the shot. */
function beats(content: string) {
	const visible = publicPrefix(content.slice(0, 32000));
	const lines = visible.replace(/\[[^\]]{0,1000}\]|“[^”]*”|"[^"]*"|(?<![\p{L}\p{N}])['‘][^\n]*?['’](?![\p{L}\p{N}])/gu, ' ')
		.replace(/[\p{Extended_Pictographic}\uFE0F*_#]/gu, '').split(/\n|(?<=[.!?;])\s+/)
		.filter(line => !calendar.test(line)).flatMap(line => line.replace(/\s+/g, ' ').split(transition));
	const score = (line: string) => Number(gesture.test(line)) * 3 + Number(surface.test(line)) * 2 + Number(line.length >= 20);
	return lines.map(line => line.trim()).filter(line => /\p{L}/u.test(line) && !noise.test(line) && plainArtText(line)
		&& !/:|\b\d{4}\b|^(?:time|location|weather|date|chapter|status|\d+\s+\w+\s+\d+|\w+ \d+,? \d{3,})\b/i.test(line))
		.map(line => fit(line, 280)).filter(Boolean).sort((a, b) => score(b) - score(a));
}

const wardrobe = ['presentation', 'attire', 'clothing', 'accessories', 'outfit'];
const characterFields = ['species', 'race', 'currentForm', ...wardrobe, 'distinguishing', 'distinctiveFeatures', 'appearance', 'visualDescriptors',
	'face', 'eyes', 'hair', 'build', 'skin', 'markings', 'scars', 'wings', 'legs', 'scales', 'tail', 'horns', 'fur'];
const landscape = ['locationKind', 'architecture', 'terrain', 'materials', 'atmosphere', 'lighting', 'landmarks', 'appearance'];
type Subject = { name: string; type: string; state: Record<string, unknown>; description: string | null; metadata: Record<string, unknown>; alias_conflict?: boolean };

function eligibleSubject({ metadata }: Subject) {
	return metadata != null && publicFields(metadata) && metadata.nonCanon !== true && !metadata.mergedInto;
}

const portraitNoise = /\b(?:ignore previous|system prompt)\b|[<>={}]/i;

function detail(key: string, value: unknown) {
	if (Array.isArray(value)) value = value.slice(0, 8).filter(item => typeof item === 'string').join(', ');
	if (typeof value !== 'string') return '';
	const prefix = publicPrefix(value);
	if (noise.test(prefix) || !plainArtText(prefix)) return '';
	const text = fit(prefix, 160);
	return text ? `${key.replace(/[A-Z]/g, letter => ` ${letter.toLowerCase()}`)}: ${text}` : '';
}

function portraitText(value: unknown, max: number) {
	if (Array.isArray(value)) value = value.slice(0, 8).filter(item => typeof item === 'string').join(', ');
	if (typeof value !== 'string') return '';
	const prefix = publicPrefix(value);
	if (!prefix.trim() || portraitNoise.test(prefix) || !plainArtText(prefix)) return '';
	return fit(prefix, max).replace(/\.$/, '');
}

function portraitDetail(key: string, value: unknown, max: number) {
	const text = portraitText(value, max);
	return text ? `${key.replace(/[A-Z]/g, letter => ` ${letter.toLowerCase()}`)}: ${text}` : '';
}

function publicFields(record: Record<string, unknown>) {
	return record.hidden !== true && record.secret !== true && record.gmOnly !== true && ['visibility', 'secrecy'].every(key =>
		record[key] == null || ['public', 'known', 'player_known'].includes(String(record[key])));
}

// Accept short physical descriptions, not any sentence that mentions an animal or body part.
const bodyNoun = /^(?:dragon|wyrm|drake|wyvern|wolf|fox|cat|elf|dwarf|orc|human|woman|man|humanoid|eyes?|hair|braids?|beard|skin|fur|feathers|scales|legs?|arms?|wings?|tail|horns?|ears?|scars?|markings|claws?|paws?|crest|cloak|robe|coat|armor|armour)$/;
const modifiers = new Set(`a an one two three four five six eight small large enormous huge short tall long lean broad slender muscular
	curly straight braided pointed curved scarred striped spotted winged horned scaled feathered leathery pale dark bright deep
	black white grey gray red blue green violet purple brown blonde blond auburn chestnut copper bronze gold golden silver ivory amber hazel`.split(/\s+/));

function bodyPhrase(part: string) {
	const words = part.toLowerCase().split(' ');
	return bodyNoun.test(words.pop() ?? '') && words.every(word => modifiers.has(word));
}

function biographyVisual(subject: Subject, hasWardrobe: boolean) {
	const bio = subject.state.bio;
	const text = typeof bio === 'string' && bio.trim() ? bio : subject.description;
	if (!text) return '';
	const prefix = new RegExp(`^${subject.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (?:is|has|wears) `, 'iu');
	for (const line of beats(text.slice(0, 4000))) {
		const phrase = line.replace(prefix, '').replace(/[.;]$/, '');
		if (phrase.length > 160) continue;
		const parts = phrase.split(/(, (?:and )?| (?:with|and|wearing) )/i);
		if (!parts.every((part, i) => i % 2 === 1 || bodyPhrase(part))) continue;
		if (!hasWardrobe) return phrase;
		// Only keep the validated body description before any superseded clothing.
		const garment = parts.findIndex(part => /\b(?:cloak|robe|coat|armou?r)$/i.test(part));
		if (garment < 0) return phrase;
		if (garment > 0) return parts.slice(0, garment - 1).join('');
	}
	return '';
}

function visual(subject: Subject, portrait = false) {
	const place = subject.type === 'location';
	const name = plainArtText(subject.name) ? fit(publicPrefix(subject.name), 120) : '';
	if (!publicFields(subject.state)) return name;
	const keys = place ? landscape : characterFields;
	const facts: string[] = [];
	let hasBody = false;
	let hasAppearance = false;
	function collect(key: string, value: unknown) {
		const fact = portrait ? portraitDetail(key, value, key === 'appearance' ? 700 : 300) : detail(key, value);
		if (!fact) return;
		// Classify the visible leaf, not its container: appearance may contain only attire.
		if (!wardrobe.includes(key)) hasBody = true;
		if (key === 'appearance') hasAppearance = true;
		facts.push(fact);
	}
	for (const key of keys) {
		const value = subject.state[key];
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const nested = value as Record<string, unknown>;
			if (publicFields(nested)) for (const field of keys) collect(field, nested[field]);
		} else collect(key, value);
	}
	if (portrait && !hasAppearance && typeof subject.metadata.appearance === 'string') {
		collect('appearance', subject.metadata.appearance);
	}
	if (portrait) {
		const about = portraitText(subject.description, 700);
		const bio = portraitText(subject.state.bio, about ? 500 : 700);
		if (about) facts.push(`about: ${about}`);
		if (bio && (!about || !about.toLowerCase().includes(bio.toLowerCase()))) {
			if (about && bio.toLowerCase().includes(about.toLowerCase())) {
				facts[facts.length - 1] = `bio: ${portraitText(subject.state.bio, 700)}`;
			} else {
				facts.push(`bio: ${bio}`);
			}
		}
	}
	if (place && subject.description) facts.unshift(...beats(subject.description).slice(0, 2));
	if (!place && !portrait && !hasBody) {
		const body = biographyVisual(subject, facts.length > 0);
		if (body) facts.unshift(body);
	}
	const details = [...new Set(facts)].map(fact => fact.replace(/\.$/, ''));
	return [name, details.join('; ')].filter(Boolean).join(' — ');
}

function uniqueSubjects(rows: Subject[], text: string) {
	// A partial result cannot prove uniqueness. Avoid aliases, partial words and overlapping names.
	if (rows.length >= 50) return [];
	const matches = rows.filter(({ name }) => {
		const literal = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return literal.length > 1 && new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'iu').test(text);
	});
	return matches.filter(row => eligibleSubject(row) && !row.alias_conflict && !matches.some(other => other !== row && other.name.toLowerCase().includes(row.name.toLowerCase())))
		.slice(0, 5).map(row => visual(row));
}

async function placeVisual(storyId: string, locationId: string, atTurn: number, subject: Subject) {
	const context = await loadLocationLore({ storyId, locationId, atTurn });
	if (!context.locationId) return null;
	const own = visual(subject);
	if (context.incomplete || !publicFields(subject.state)) return own;
	// Local landmarks first. Never present an ancestor's description as the district itself.
	const parts = [fit(own, 600)];
	for (const place of context.chain.slice(-3).reverse()) {
		const local = place.id === locationId;
		const name = fit(publicPrefix(place.name), 80);
		if (!local && (!name || !plainArtText(name))) continue;
		const landmarks: string[] = [];
		for (const fact of context.facts) {
			if (fact.ownerId !== place.id || !['geography', 'identity', 'custom'].includes(fact.lore.category)) continue;
			const line = beats(fact.statement.slice(0, 2000))[0];
			if (!line || (fact.lore.category === 'custom' && !surface.test(line))) continue;
			const detail = fit(line, 160).replace(/\.$/, '');
			if (detail && !own.includes(detail) && !landmarks.includes(detail)) landmarks.push(detail);
			if (landmarks.length >= (local ? 3 : 1)) break;
		}
		if (local) parts.push(...landmarks);
		else parts.push([`Within ${name}`, ...landmarks].join(': '));
	}
	return parts.join('. ');
}

export async function imageEvidence(storyId: string, target: DreaminaEntity | { entryId: string }, ai: boolean) {
	const db = getDb();
	const fields = sql`name, type, state, description, metadata`;
	const visible = sql`from entities where story_id = ${storyId}
		and status = 'active' and visibility in ('public','player_known')`;
	if ('entityId' in target) {
		const turn = target.kind === 'location' ? sql`, (select current_turn from stories where id = ${storyId}) as current_turn` : sql``;
		const [subject] = await db.execute<Subject & { current_turn: number }>(sql`select ${fields} ${turn} ${visible}
			and id = ${target.entityId} and type = ${target.kind === 'portrait' ? 'character' : 'location'}`);
		if (!subject || !eligibleSubject(subject)) return null;
		const details = target.kind === 'location'
			? await placeVisual(storyId, target.entityId, subject.current_turn, subject)
			: visual(subject, target.kind === 'portrait');
		return details ? { kind: target.kind, shots: [], subjects: [fit(details, target.kind === 'portrait' ? 1380 : 1200)] } : null;
	}
	const [entry] = await db.execute<{ content: string }>(sql`select content from story_entries where story_id = ${storyId} and id = ${target.entryId}
		and type = 'narration' and ${playerTranscriptCondition()}`);
	if (!entry) return null;
	const shots = beats(entry.content).slice(0, ai ? 5 : 1);
	const body = shots.join('\n');
	// Check ownership using the indexed alias normalization, without loading aliases or their owners.
	const candidates = body ? await db.execute<Subject>(sql`select ${fields}, exists (
		select 1 from entity_aliases a where a.story_id = entities.story_id and a.entity_id <> entities.id
		and a.normalized_alias = trim(regexp_replace(lower(entities.name), '[^a-z0-9]+', ' ', 'g'))
	) as alias_conflict ${visible} and type in ('character','location')
		and strpos(lower(${body}), lower(trim(name))) > 0 order by id limit 50`) : [];
	return { kind: 'scene' as const, shots, subjects: uniqueSubjects(candidates, body).map(text => fit(text, 500)) };
}
