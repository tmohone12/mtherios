import { normalizeCharacterCard, renderCharacterCard, type CharacterCardTier } from './characterContext';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';

type PromptEntity = {
	id: string;
	name: string;
	description?: string | null;
	status?: string | null;
	state?: unknown;
	metadata?: unknown;
};

export interface CharacterPromptSource {
	entity: PromptEntity;
	affiliations: string[];
	gmLinks?: Array<{ text: string; secret: boolean }>;
	tier: CharacterCardTier;
	query: string;
	/** Reviewed XML/scene projection card for this actor: narrator-visible, actor-safe evidence. */
	scopedText?: string;
	/** Selected memories that belong to this actor alone (renderedItems from actor recall). */
	actorMemories?: Array<{ id: string; text: string }>;
}

export interface CharacterPromptViews {
	actorText: string;
	narratorText: string;
	/** Fields whose text was already present in the scoped card and were not repeated. */
	deduped: string[];
}

const CARD_BUDGETS: Record<CharacterCardTier, { base: number; continuity: number }> = {
	ensemble: { base: 900, continuity: 1200 },
	scene: { base: 1400, continuity: 1800 },
	addressed: { base: 4200, continuity: 4200 },
};

function normalizeText(value: string): string {
	return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Remove GM-only timeline links: they belong to the narrator view, never an actor view. */
function stripGmOnlyLinks(text: string): string {
	return text.split(/\r?\n/)
		.filter(line => !/^\s*-\s+(?:\[secret narrator-only\]\s+)?linked:/u.test(line) && !line.includes('[secret narrator-only]'))
		.join('\n');
}

/** Strip the presentation label so a card section and a scoped line can be compared by content. */
function lineValue(line: string): string {
	const section = /^\s*\[[^\]]+\]:\s*(.*)$/u.exec(line);
	if (section) return section[1].trim();
	const bullet = /^\s*[-*]\s+(.*)$/u.exec(line);
	if (bullet) return bullet[1].trim();
	const scoped = /^(?:Only\b|Role|Identity|Now\b|Posture|Condition|Acting|Voice|Disposition|Wants|Plan|Constraint|Opportunity|Remembers|Open\b|Optional\b|Private to this character\b)/u;
	if (scoped.test(line)) {
		const rest = line.replace(/^\S+(?:\s+\[[^\]]+\])?\s*/u, '');
		return rest.trim();
	}
	return line.trim();
}

function valuesOf(lines: string[]): string[] {
	return lines.map(line => normalizeText(lineValue(line))).filter(value => value.length >= 4);
}

function isCovered(value: string, existing: string[]): boolean {
	if (!value) return false;
	return existing.some(text => text.includes(value) || (text.length >= 8 && value.includes(text)));
}

function isAllowedCardAddition(line: string): boolean {
	// With reviewed scoped scene evidence the XML/projected card owns identity and portrayal.
	// Only canonical current state and actor-held memories may supplement it; raw appearance,
	// personality, voice, biography, goals and affiliations stay out of the scoped view.
	return /^(\[Key History\]|\[Current\b|\[Remembered continuity\]|-\s+(?:known fact:|did:|saw:|knew:|knows:|(?:\[secret narrator-only\]\s+)?linked:))/u.test(line);
}

function mergeScopedText(cardText: string, scopedText: string, tier: CharacterCardTier): { text: string; deduped: string[] } {
	const scoped = scopedText.trim();
	if (!scoped) return { text: cardText, deduped: [] };
	const cardLines = cardText.split(/\r?\n/).filter(line => line.length > 0);
	const scopedLines = scoped.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	const scopedValues = valuesOf(scopedLines);
	const deduped: string[] = [];
	const additions: string[] = [];
	for (const line of cardLines.slice(1)) {
		if (!isAllowedCardAddition(line)) continue;
		if (line.startsWith('[Remembered continuity]')) continue;
		const value = normalizeText(lineValue(line));
		if (value && isCovered(value, scopedValues)) {
			deduped.push(line);
			continue;
		}
		additions.push(line);
	}
	const header = cardLines[0];
	const budget = CARD_BUDGETS[tier];
	const cap = Math.max(cardText.includes('[Remembered continuity]') ? budget.continuity : budget.base, scoped.length);
	const base = [header, ...scopedLines].filter(Boolean).join('\n');
	const lines = [header, ...scopedLines];
	let used = base.length;
	let continuityHeaderAdded = false;
	for (const line of additions) {
		if (line.startsWith('- ')) {
			if (!continuityHeaderAdded) {
				if (used + 1 + '[Remembered continuity]:'.length > cap) continue;
				lines.push('[Remembered continuity]:');
				used += 1 + '[Remembered continuity]:'.length;
				continuityHeaderAdded = true;
			}
		}
		if (used + 1 + line.length > cap) continue;
		lines.push(line);
		used += 1 + line.length;
	}
	return { text: lines.filter(Boolean).join('\n'), deduped };
}

/** Append a reviewed scoped card to free-form legacy template text without repeating covered lines. */
function appendScopedText(text: string, scopedText: string | undefined): string {
	const scoped = scopedText?.trim();
	if (!scoped) return text;
	const existing = valuesOf(text.split(/\r?\n/));
	const additions: string[] = [];
	for (const raw of scoped.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
		const value = normalizeText(lineValue(raw));
		if (value && isCovered(value, existing)) continue;
		if (value) existing.push(value);
		additions.push(raw);
	}
	return additions.length ? [text, ...additions].filter(Boolean).join('\n') : text;
}

function appendActorMemories(text: string, memories: Array<{ id: string; text: string }> | undefined): string {
	if (!memories?.length) return text;
	const existing = valuesOf(text.split(/\r?\n/));
	const additions: string[] = [];
	for (const memory of memories) {
		const line = memory.text.trim();
		if (!line) continue;
		const value = normalizeText(lineValue(line));
		if (value && isCovered(value, existing)) continue;
		existing.push(value);
		additions.push(line.startsWith('- ') ? line : `- ${line}`);
	}
	return additions.length ? [text, '[Selected actor memories]:', ...additions].join('\n') : text;
}

/**
 * Normalize one character card once, render the actor-safe and narrator views from that shared card,
 * and fold the reviewed scoped scene card/actor memories into both without repeating covered lines.
 */
export function renderCharacterPromptViews(source: CharacterPromptSource): CharacterPromptViews {
	const card = normalizeCharacterCard({
		entity: source.entity,
		affiliations: source.affiliations,
		gmLinks: source.gmLinks,
	});
	const actorCard = renderCharacterCard(card, { tier: source.tier, view: 'actor', query: source.query }).text;
	// The narrator view differs only by GM-only links; never render it twice when there are none.
	const narratorCard = source.gmLinks?.length
		? renderCharacterCard(card, { tier: source.tier, view: 'narrator', query: source.query }).text
		: actorCard;
	const actorMerged = source.scopedText ? mergeScopedText(actorCard, source.scopedText, source.tier) : { text: actorCard, deduped: [] };
	const narratorBase = source.scopedText ? mergeScopedText(narratorCard, source.scopedText, source.tier) : { text: narratorCard, deduped: [] };
	return {
		actorText: appendActorMemories(stripGmOnlyLinks(actorMerged.text), source.actorMemories),
		narratorText: appendActorMemories(narratorBase.text, source.actorMemories),
		deduped: [...new Set([...actorMerged.deduped, ...narratorBase.deduped])],
	};
}

/**
 * Fold a scoped card and actor-specific memories into custom template (free-form) character text:
 * both views receive each addition once; GM-only timeline links stay out of the actor view.
 */
export function renderLegacyCharacterPromptViews(input: {
	actorText: string;
	narratorText: string;
	scopedText?: string;
	actorMemories?: Array<{ id: string; text: string }>;
}): CharacterPromptViews {
	const actorBase = stripGmOnlyLinks(input.actorText);
	return {
		actorText: appendActorMemories(appendScopedText(actorBase, input.scopedText), input.actorMemories),
		narratorText: appendActorMemories(appendScopedText(input.narratorText, input.scopedText), input.actorMemories),
		deduped: [],
	};
}

/**
 * Route actor-only memory lines (`Only <name> [<id>] ...`) to that actor's context and remove the
 * exact duplicate line from the generic recall packet, keeping its source id for receipts.
 */
export function takeActorSpecificMemories(
	retrieved: RetrievedMemoryPacket,
	actors: Array<{ id: string; name: string }>,
): { retrieved: RetrievedMemoryPacket; byActor: Map<string, Array<{ id: string; text: string }>> } {
	const items = retrieved.renderedItems ?? [];
	const byActor = new Map<string, Array<{ id: string; text: string }>>();
	if (!items.length || !actors.length) return { retrieved, byActor };
	// Only groundActorRecall produces this exact packet shape. Never infer ownership
	// from display names or strip individual lines out of a multiline memory.
	if (items.map(item => item.text).join('\n') !== retrieved.packet) return { retrieved, byActor };
	const remaining: typeof items = [];
	for (const item of items) {
		const actorId = actors.find(actor => item.text.startsWith(`Only ${actor.id} [${item.id}] `))?.id;
		if (!actorId) { remaining.push(item); continue; }
		const list = byActor.get(actorId) ?? [];
		list.push(item);
		byActor.set(actorId, list);
	}
	if (!byActor.size) return { retrieved, byActor };
	return {
		byActor,
		retrieved: {
			...retrieved,
			packet: remaining.map(item => item.text).join('\n'),
			renderedItems: remaining,
		},
	};
}
