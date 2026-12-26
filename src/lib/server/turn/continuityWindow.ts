import type { CampaignStateFact } from '$lib/contracts/campaignState';
import type { RetrievedMemoryPacket, TurnContextReceipt } from '$lib/contracts/memory';
import { extractSceneExchanges } from '$lib/server/memory/sceneExchanges';
import type { SceneExchange, SceneCheckpointNote, SceneCheckpointSelection } from '$lib/contracts/sceneCheckpoint';
import { extractSceneNotes, sceneCheckpointSources } from '$lib/server/memory/sceneCheckpoint';
import { isParallelPovEntry, latestNarrationForPov, isOpenParallelPov } from '$lib/services/ai/context/parallelPov';
import { countTokens } from '$lib/utils/tokens';
import { isNarrativeTimelineEvent } from '$lib/server/events/timeline';
import { characterAliases } from '$lib/utils/characterState';
import { lookupMentioned, MEMORY_SUPERSESSION_KEYS, memoryQueryTokens, relevantMemoryExcerpt } from '$lib/server/memory/ranking';
import type { TurnContext } from './context';
import type { DroppableContextBlock } from './inputCap';
import { sliceWellFormedText } from './wellFormedText';

/** Target for the entire first request, including instructions and tool definitions.
 * Author-pinned text and state needed for adjudication may exceed this soft target.
 * The model capacity check in the transport is always enforced separately. */
export const ORDINARY_INPUT_TOKENS = 8_000;
export const DEFAULT_RECALL_TOKENS = 900;
export const MAX_DIALOGUE_TOKENS = 3_400;

export function continuityTarget(env: Record<string, string | undefined> = process.env, inputRoom = ORDINARY_INPUT_TOKENS): number | undefined {
	if (env.MYTHENGINE_CONTEXT_MODE === 'classic') return undefined;
	const configured = Number(env.MTHERIOS_TURN_INPUT_TOKEN_CAP);
	const cap = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : ORDINARY_INPUT_TOKENS;
	return Math.max(1, Math.min(ORDINARY_INPUT_TOKENS, Math.floor(inputRoom), cap));
}

/** A direct question should preserve the exchange the other person heard.
 * The player's silent thoughts are still available in private narrative turns. */
export function directedQuestion(action: string, type?: string): boolean {
	if (type === 'think' || type === 'ooc') return false;
	return /^(?:(?:I|we)\s+)?(?:ask|question|press)\s+(?!(?:myself|ourselves)\b)/iu.test(action.trim())
		|| (type === 'say' && action.includes('?'));
}

export type WindowReceipt = NonNullable<TurnContextReceipt['budgets']['continuity']>;

const common = new Set('the and she him her his for are how why did has was our you can may now who this that there them these those when here have will with tell what about were from first after which then where could would should again remember other your into before does through their they still more some while speak asks says look'.split(' '));
const words = (s: string) => (s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
	.filter(w => (w.length >= 3 || /\p{Script=Han}/u.test(w) || /^\d+$/.test(w)) && !common.has(w));
const clean = (value: string) => value.replace(/\s+/gu, ' ').trim();

export function excerpt(text: string, tokens: number): string {
	if (!text || tokens < 6) return '';
	const candidate = text.slice(0, tokens * 12);
	if (candidate.length === text.length && countTokens(candidate) <= tokens) return text;
	let lo = 0, hi = candidate.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (countTokens(candidate.slice(0, mid)) < tokens - 1) lo = mid;
		else hi = mid - 1;
	}
	return sliceWellFormedText(candidate, lo).trimEnd() + '…';
}

/** Whole records in priority order. Never make half a source look like a complete one. */
export function fitRows<T>(items: readonly T[], render: (item: T) => string, budget: number): T[] {
	const selected: T[] = [];
	for (const item of items) {
		if (budget < 4) break;
		const cost = countTokens(render(item)) + 1;
		if (cost > budget) continue;
		selected.push(item);
		budget -= cost;
	}
	return selected;
}


function originalFlags(meta?: Record<string, unknown> | null): Record<string, unknown> {
	const original = meta?.originalMetadata;
	return original && typeof original === 'object' ? { ...original, ...meta } : (meta ?? {});
}

export function currentBond(ctx: TurnContext, edge: NonNullable<TurnContext['relationships']>[number]) {
	const meta = originalFlags(edge.metadata);
	return edge.storyId === ctx.story.id && !['owns', 'located-in'].includes(edge.type)
		&& !excludedHistory(meta) && meta.historical !== true
		&& !['former', 'superseded', 'archived', 'inactive', 'proposed', 'deleted', 'rejected'].includes(String(meta.status))
		&& !(typeof meta.validFromTurn === 'number' && meta.validFromTurn > ctx.story.currentTurn)
		&& !(typeof meta.validToTurn === 'number' && meta.validToTurn <= ctx.story.currentTurn);
}

/** Canonical, current bonds touching this scene. Never turn a stored tie
 * into a location assertion, a transfer, or shared knowledge. */
export function sceneBonds(ctx: TurnContext, sceneIds: Set<string>, query: string, playerId?: string) {
	if (ctx.scenePov) return [];
	const names = new Map(ctx.entities.filter(row => row.status !== 'deleted' && row.status !== 'archived'
		&& row.visibility !== 'secret' && !row.metadata?.mergedInto).map(row => [row.id, row.name]));
	for (const row of ctx.linkedNames ?? []) names.set(row.id, row.name);
	const terms = new Set(words(query));
	const identities = new Set((ctx.relationships ?? []).flatMap(row => [row.sourceEntityId, row.targetEntityId]));
	const namedByAlias = new Set(ctx.entities.filter(row => identities.has(row.id)
		&& characterAliases(row).some(alias => lookupMentioned(query, alias))).map(row => row.id));
	const candidates = (ctx.relationships ?? []).flatMap(edge => {
		if (!currentBond(ctx, edge)) return [];
		const a = names.get(edge.sourceEntityId), b = names.get(edge.targetEntityId);
		if (!a || !b) return [];
		const ids = [edge.sourceEntityId, edge.targetEntityId];
		const present = ids.filter(id => id !== playerId && sceneIds.has(id)).length;
		const focus = [a, b].filter((name, i) => namedByAlias.has(ids[i]) || words(name).some(term => terms.has(term))).length;
		if (!present && !focus) return [];
		const tie = edge.label && edge.type !== edge.label ? edge.type + ' (' + edge.label + ')' : edge.type;
		const text = `- ${a} ${edge.bidirectional ? '↔' : '→'} ${b} · ${excerpt(clean(tie), 42)}`;
		const score = focus * 6 + present * 3 + (ids.includes(playerId ?? '') ? 4 : 0);
		return [{ edge, text, score }];
	}).sort((a, b) => b.score - a.score || Math.abs(b.edge.strength) - Math.abs(a.edge.strength) || a.edge.id.localeCompare(b.edge.id));
	return fitRows(candidates, item => item.text, 210).slice(0, 8);
}

type Rank = (text: string, sourceIds?: readonly string[]) => number;

/** One hop from the current cast, place, recalled evidence and active obligations.
 * Used only to rank GM evidence. A link never grants knowledge to an actor. */
export function sceneRank(ctx: TurnContext, packet: RetrievedMemoryPacket, sceneIds: Set<string>, playerId?: string, bonds = sceneBonds(ctx, sceneIds, packet.query, playerId)): Rank {
	const query = new Set(memoryQueryTokens(packet.query));
	const names = new Set<string>();
	const sources = new Set<string>();
	const connected = new Set<string>();
	for (const { edge } of bonds) {
		connected.add(edge.sourceEntityId);
		connected.add(edge.targetEntityId);
		for (const id of [...(edge.sourceEntryIds ?? []), ...(edge.sourceEventIds ?? [])]) sources.add(id);
	}
	for (const belief of ctx.beliefs) {
		if (belief.visibility === 'secret' || !sceneIds.has(belief.believerEntityId)) continue;
		for (const id of [...(belief.sourceEntryIds ?? []), ...(belief.evidenceEventIds ?? []), ...(belief.sourceEventIds ?? [])]) sources.add(id);
	}
	if (!ctx.timeSkip && !ctx.scenePov) {
		const projection = ctx.sceneCheckpoint?.projection;
		for (const beat of projection?.completedBeats.slice(-4) ?? []) sources.add(beat.sourceEventId);
		const handoff = projection?.handoff;
		if (handoff && handoff.turn === ctx.story.currentTurn && handoff.sourceEntryId === ctx.sceneCheckpoint?.sourceEntryIds.at(-1)) {
			for (const id of handoff.changedEntityIds) connected.add(id);
			sources.add(handoff.sourceEntryId);
		}
	}
	for (const event of ctx.gmBrief?.dueEvents ?? []) sources.add(event.id);
	for (const node of packet.nodes) {
		if (node.storyId !== ctx.story.id || node.visibility === 'secret') continue;
		for (const id of [...(node.sourceEntryIds ?? []), ...(node.sourceEventIds ?? [])]) sources.add(id);
		for (const id of node.entityIds ?? []) connected.add(id);
	}
	for (const entity of ctx.entities) {
		if (entity.id === playerId || entity.status !== 'active' || entity.visibility === 'secret' || entity.metadata?.mergedInto) continue;
		if (sceneIds.has(entity.id) || connected.has(entity.id)) {
			for (const word of words(entity.name)) names.add(word);
		}
	}
	for (const row of ctx.linkedNames ?? []) if (connected.has(row.id)) for (const word of words(row.name)) names.add(word);
	const obligations = new Set<string>();
	for (const agreement of ctx.agreements) {
		if (!['active', 'contested'].includes(agreement.status) || agreement.secrecy === 'secret') continue;
		if (!agreement.parties.some(party => sceneIds.has(party) || words(party).some(word => names.has(word)))) continue;
		for (const id of [...(agreement.sourceEntryIds ?? []), ...(agreement.sourceEventIds ?? [])]) sources.add(id);
		for (const word of words(agreement.terms).slice(0, 12)) obligations.add(word);
	}
	return (text, ids) => {
		let score = ids?.some(id => sources.has(id)) ? 15 : 0;
		for (const term of new Set(words(text))) {
			if (query.has(term)) score += 9;
			if (names.has(term)) score += 4;
			if (obligations.has(term)) score += 2;
		}
		if (score && /\b(death|died|grief|vow|betray\w*|forgiv\w*|abandon\w*|wound\w*|refus\w*|rescu\w*|swore|debt|oath|promis\w*)\b/i.test(text)) score += 3;
		return score;
	};
}

export function chooseCampaignFacts(facts: CampaignStateFact[], rank: Rank, lastPosition: number) {
	const candidates = facts.map(fact => {
		const relevance = rank(fact.statement, [fact.sourceEntryId]);
		return { fact, score: relevance + (fact.kind === 'current' ? 4 : 1) + (lastPosition - fact.sourcePosition < 8 ? 10 : 0) };
	}).sort((a, b) => b.score - a.score || b.fact.sourcePosition - a.fact.sourcePosition);
	const kept = fitRows(candidates, ({ fact }) => JSON.stringify([fact.key, fact.statement, fact.sourceEntryId, fact.sourcePosition, fact.kind]), 430);
	return kept.map(item => item.fact).sort((a, b) => a.sourcePosition - b.sourcePosition);
}

type Source = { kind: 'sagas' | 'arcs' | 'chapters'; id: string; number: number; title: string; text: string; end: number; score: number };
type Cite = (kind: string, id: string, text: string) => string;

export function supersededSourceIds(rows: readonly { metadata?: unknown }[]) {
	const replaced = new Set<string>();
	for (const row of rows) {
		const meta = row.metadata as Record<string, unknown> | null;
		const original = meta?.originalMetadata as Record<string, unknown> | undefined;
		for (const key of MEMORY_SUPERSESSION_KEYS) {
			const ids = meta?.[key] ?? original?.[key];
			for (const id of Array.isArray(ids) ? ids : [ids]) if (typeof id === 'string' && id.trim()) replaced.add(id.trim());
		}
	}
	return replaced;
}

// Effectiveness is independent of disclosure: a private revision may veto an
// obsolete source, while a scheduled or off-branch revision cannot do so.
export function effectiveHistoryFlags(meta: Record<string, unknown>, turn: number, explicitMain = false): boolean {
	const primary = (value: unknown) => explicitMain ? value == null || value === 'main' : !value;
	return !meta.retracted && !meta.retired && primary(meta.branchId) && primary(meta.branch_id)
		&& (!meta.status || ['active', 'committed', 'accepted'].includes(String(meta.status)))
		&& ![meta.actionType, meta.action_type].some(value => String(value).toLowerCase() === 'think')
		&& !(Number(meta.validFromTurn) > turn) && (meta.validToTurn == null || Number(meta.validToTurn) > turn)
		&& isNarrativeTimelineEvent({ status: 'committed', metadata: meta })
		&& (!meta.originalMetadata || effectiveHistoryFlags(meta.originalMetadata as Record<string, unknown>, turn, explicitMain));
}

type HistoryEvent = Pick<TurnContext['events'][number], 'type' | 'status' | 'createdTurn' | 'occurredTurn' | 'metadata'>;
export function effectiveHistoryEvent(event: HistoryEvent, turn: number, explicitMain = false) {
	return event.status === 'committed' && !(event.createdTurn > turn || (event.occurredTurn ?? 0) > turn)
		&& isNarrativeTimelineEvent(event) && effectiveHistoryFlags(event.metadata ?? {}, turn, explicitMain);
}

export function historyRetractions(ctx: TurnContext, packet?: RetrievedMemoryPacket) {
	const replaced = supersededSourceIds([
		...ctx.events.filter(event => event.type === 'correction' && effectiveHistoryEvent(event, ctx.story.currentTurn)
			&& !ctx.retractedSourceIds?.includes(event.id)),
		...(packet?.nodes ?? []).filter(node => node.storyId === ctx.story.id && node.type !== 'npc_belief'),
	]);
	for (const id of ctx.retractedSourceIds ?? []) replaced.add(id);
	return replaced;
}

export function excludedHistory(meta?: Record<string, unknown> | null) {
	const flags = originalFlags(meta);
	return Boolean(flags.retracted || flags.visibility === 'secret' || flags.secrecy === 'secret'
		|| !isNarrativeTimelineEvent({ status: 'committed', metadata: flags }));
}

/** Use source chapters even under a later rollup. An arc often drops names,
 * numbers and promises that become decisive many turns later. */
export function sceneHistory(ctx: TurnContext, rank: Rank, cite: Cite, normalize: (text: string) => string, packet?: RetrievedMemoryPacket): string {
	if (ctx.scenePov) return '';
	const rows: Source[] = [];
	const chapters = new Map<string, number>();
	const rolledUp = new Set<string>();
	// A historical summary must not quietly reintroduce retracted evidence,
	// including through its parent rollups.
	const replaced = historyRetractions(ctx, packet);
	for (const row of ctx.earlierChapters ?? []) {
		chapters.set(row.id, row.number);
		if (row.excluded) replaced.add(row.id);
	}
	const arcs = new Map<string, number>();
	const add = (kind: Source['kind'], row: { id: string; storyId?: string; number: number; title: string | null; metadata?: unknown; sourceEventIds?: string[] }, text: string, end: number, ids?: string[]) => {
		const meta = row.metadata as Record<string, unknown> | undefined;
		const links = [...(ids ?? []), ...(row.sourceEventIds ?? [])];
		if ((row.storyId && row.storyId !== ctx.story.id) || excludedHistory(meta)
			|| links.some(id => replaced.has(id)) || replaced.has(row.id)) {
			replaced.add(row.id);
			return;
		}
		if (!text) return;
		const title = row.title ?? '';
		const score = rank(title + ' ' + text, links);
		// Keep a recent handoff even on an action with no distinctive words.
		if (!score && end < (ctx.chapters.at(-1)?.number ?? 0) - 1) return;
		rows.push({ kind, id: row.id, number: row.number, title, text, end, score });
	};
	for (const chapter of ctx.chapters) {
		chapters.set(chapter.id, chapter.number);
		const details = [...(chapter.irreversibleChanges ?? []), ...(chapter.promisesDebtsOaths ?? []),
			...(chapter.npcKnowledgeChanges ?? []).map(change => 'Individual knowledge at the time: ' + JSON.stringify(change)),
			...(chapter.discoveredClues ?? []), ...(chapter.relationshipChanges ?? []), ...(chapter.factionChanges ?? [])];
		add('chapters', chapter, [normalize(chapter.sceneOutcome || ''), ...details].filter(Boolean).join('\n'), chapter.number, chapter.sourceEntryIds);
	}
	for (const arc of ctx.arcs) {
		const end = Math.max(0, ...arc.chapterIds.map(id => chapters.get(id) ?? 0));
		arcs.set(arc.id, end);
		if (arc.chapterIds.some(id => replaced.has(id))) replaced.add(arc.id);
		const actors = Array.isArray(arc.metadata?.characterArcs) ? arc.metadata.characterArcs : [];
		const changes = actors.flatMap(change => typeof change?.name === 'string' && typeof change?.development === 'string'
			? [change.name + ' (past development): ' + change.development] : []);
		add('arcs', arc, [normalize(arc.summary || ''), ...changes].filter(Boolean).join('\n'), end);
	}
	for (const saga of ctx.sagas) {
		if (saga.metadata?.summarySource !== 'llm' || !saga.arcIds?.length || saga.arcIds.some(id => !arcs.has(id) || rolledUp.has(id))) continue;
		if (saga.arcIds.some(id => replaced.has(id))) continue;
		for (const id of saga.arcIds) rolledUp.add(id);
		add('sagas', saga, normalize(saga.summary || ''), Math.max(...saga.arcIds.map(id => arcs.get(id) ?? 0)));
	}
	const last = ctx.chapters.at(-1)?.id;
	const priority = (row: Source) => row.score + (row.id === last ? 8 : 0);
	rows.sort((a, b) => priority(b) - priority(a) || b.end - a.end || a.id.localeCompare(b.id));
	const seen = new Set<string>();
	const kept: Array<{ end: number; text: string }> = [];
	const terms = memoryQueryTokens(packet?.query ?? '');
	let room = 680;
	for (const row of rows.slice(0, 24)) {
		if (room < 45 || kept.length >= 6) break;
		const sentences = row.text.split(/(?<=[.!?])\s+|\n+/u).map(clean).filter(Boolean);
		const pieces = sentences.map((s, i) => ({ s, i, score: rank(s) }))
			.sort((a, b) => b.score - a.score || b.i - a.i);
		const selected: typeof pieces = [];
		const label = row.kind === 'chapters' ? 'Chapter' : row.kind === 'arcs' ? 'Arc' : 'Saga';
		const header = `${label} ${row.number} · ${excerpt(clean(row.title), 24)}`;
		let budget = Math.min(150, room - countTokens(header) - 5);
		for (const piece of pieces) {
			if (selected.length >= 3 || budget < 15) break;
			if (seen.has(piece.s)) continue;
			let s = excerpt(piece.s, budget);
			if (s !== piece.s && terms.length && piece.score > 0) {
				const match = relevantMemoryExcerpt(piece.s, terms, budget * 3);
				if (rank(match) > rank(s)) s = excerpt(match, budget);
			}
			seen.add(piece.s);
			selected.push({ ...piece, s });
			budget -= countTokens(s) + 1;
		}
		if (!selected.length) continue;
		const text = header + '\n' + selected.sort((a, b) => a.i - b.i).map(p => p.s).join(' … ');
		kept.push({ end: row.end, text: cite(row.kind, row.id, text) });
		room -= countTokens(text) + 2;
	}
	return kept.length ? ['Earlier evidence (selected excerpts, oldest first). Check against current facts. Beliefs and past plans may be wrong.',
		...kept.sort((a, b) => a.end - b.end).map(item => item.text)].join('\n') : '';
}

type ExchangeCapture = (kind: string, id: string, text: string) => string;
function renderExchange(item: SceneExchange, before: number, shown = new Set<string>(), capture?: ExchangeCapture) {
	const fields = ([['asked', item.question], ['reply', item.response], ['observed', item.reaction]] as const)
		.flatMap(([label, part]) => {
			if (!part || part.position >= before) return [];
			const ref = `${label} [entry:${part.sourceEntryId}]`;
			if (shown.has(part.sourceEntryId)) return [ref];
			shown.add(part.sourceEntryId);
			const text = `${ref} ${part.speaker ?? ''}${part.addressee ? ` to ${part.addressee}` : ''}: ${JSON.stringify(part.text)}`;
			return [capture ? capture('sceneExchangeSources', part.sourceEntryId, text) : text];
		});
	return `- Earlier exchange (${item.status}): ${fields.join(' / ')}`;
}

export function renderExchanges(items: SceneExchange[], before: number, capture?: ExchangeCapture) {
	const shown = new Set<string>();
	return items.map(item => renderExchange(item, before, shown, capture));
}

export function chooseCheckpointNotes(notes: SceneCheckpointNote[], rank: Rank, budget = 350) {
	const unique = new Map(notes.map(note => [note.text, note]));
	const sorted = [...unique.values()].map(note => ({ note, score: rank(note.text, [note.sourceEntryId])
		+ (note.kind === 'commitment' ? 4 : note.kind === 'last_beat' ? 2 : 0) }))
		.sort((a, b) => b.score - a.score || b.note.position - a.note.position);
	return fitRows(sorted, ({ note }) => `[entry:${note.sourceEntryId} position:${note.position}] ${JSON.stringify(note.text)}`, budget)
		.map(item => item.note).sort((a, b) => a.position - b.position);
}

/** Limit the dialogue to its viewpoint. A cutaway receives its own latest
 * narration, never the primary character's private exchanges. */
export function viewpointEntries(ctx: TurnContext) {
	const entries = ctx.recentEntries;
	if (ctx.scenePov) {
		if (isOpenParallelPov(ctx.scenePov) && !ctx.scenePov.direction?.startsWith('continue the latest parallel POV')) return [];
		const previous = latestNarrationForPov(entries, ctx.scenePov);
		return previous ? [previous] : [];
	}
	const parallel = new Set(entries.filter(isParallelPovEntry).map(row => row.id));
	return entries.filter(row => !parallel.has(row.id) && (!row.parentId || !parallel.has(row.parentId))
		&& !/^\s*###\s*Parallel POV/imu.test(row.content));
}

/** Keep a promise available even on a cold start or while the worker is
 * catching up. Use exact accepted sentences, never a generated paraphrase. */
export function sceneEvidence(ctx: TurnContext, before: number, rank: Rank, playerName?: string): SceneCheckpointSelection | undefined {
	if (!before || ctx.scenePov || ctx.timeSkip) return undefined;
	const retired = historyRetractions(ctx);
	const tail = sceneCheckpointSources(ctx.recentEntries.filter(row => !retired.has(row.id) && !(row.parentId && retired.has(row.parentId))));
	if (tail.entries.at(-1)?.branchId) return undefined;
	const checkpoint = ctx.sceneCheckpoint;
	const saved = checkpoint && checkpoint.sceneAfter === ctx.sceneAfter && !checkpoint.branchId
		&& checkpoint.storyId === ctx.story.id && checkpoint.scene === tail.scene
		&& checkpoint.locationId === ctx.story.currentLocationId && tail.entries[0]?.position <= checkpoint.sourceEnd
		&& !checkpoint.sourceEntryIds.some(id => retired.has(id)) ? checkpoint : null;
	const cached = (saved?.notes ?? []).filter(note => note.position < before);
	const pending = tail.entries.filter(row => row.position < before && row.position > (saved?.sourceEnd ?? -1));
	const extra = extractSceneNotes(pending).filter(note => note.kind === 'commitment' || note.kind === 'question' || rank(note.text) > 0);
	// The checkpoint can cover three times the hydrated tail. Never replace
	// its older exchanges with a partial replay while the worker catches up.
	const all = saved?.exchanges && saved.sourceEnd === tail.entries.at(-1)?.position
		? saved.exchanges : extractSceneExchanges(tail.entries, playerName, saved?.exchanges);
	const covered = all.flatMap(item => [item.question, item.response, item.reaction]);
	const render = (item: SceneExchange) => renderExchange(item, before);
	const ranked = all.filter(item => item.status !== 'answered' && item.question.position < before).map(item => {
		const parts = [item.question, item.response, item.reaction].filter(part => part !== undefined);
		const score = rank(parts.map(part => `${part.speaker ?? ''} ${part.addressee ?? ''} ${part.text}`).join(' '),
			parts.map(part => part.sourceEntryId));
		return { item, score };
	}).filter(row => row.score > 0).sort((a, b) => b.score - a.score || b.item.question.position - a.item.question.position);
	const exchanges = fitRows(ranked.map(row => row.item), render, 350).slice(0, 3)
		.sort((a, b) => a.question.position - b.question.position);
	const remaining = 350 - exchanges.reduce((total, item) => total + countTokens(render(item)) + 1, 0);
	const independent = [...cached, ...extra].filter(note => !covered.some(part => part && part.sourceEntryId === note.sourceEntryId
		&& (note.text.includes(part.text) || part.text.includes(note.text))));
	const selected = chooseCheckpointNotes(independent, rank, remaining);
	if (!selected.length && !exchanges.length) return undefined;
	const id = saved?.id ?? `evidence_${ctx.story.id}_${pending.at(-1)!.id}`;
	return {
		id, scene: saved?.scene ?? tail.scene,
		...(exchanges.length ? { exchanges } : {}),
		sourceStart: saved?.sourceStart ?? pending[0].position,
		sourceEnd: pending.at(-1)?.position ?? saved!.sourceEnd,
		sourceCount: (saved?.sourceEntryIds.length ?? 0) + pending.length,
		notes: selected.map(note => ({ ...note, id: saved?.notes.includes(note)
			? `${saved.id}:note-${saved.notes.indexOf(note)}` : `entry:${note.sourceEntryId}:sentence-${extra.indexOf(note)}` })),
		...(saved?.projection ? { projection: saved.projection } : {}),
	};
}

/** Decide which optional pages fit as whole units. Never slice a warning away
 * from the information it qualifies, or split an actor from a belief. */
export function heldPages(parts: { id: DroppableContextBlock; text: string }[], room: number, query: string) {
	const priority: DroppableContextBlock[] = ['sceneContinuity', 'locationLore',
		'openCampaignThreads', 'threads', 'timelineBrief', 'factionCanon', 'presentEntities', 'wiki'];
	if (/\b(faction|army|council|ships|treasury|alliance|treaty|house|clan)\b/i.test(query)) priority.unshift('factionCanon');
	if (/\b(history|lore|research|archive|wiki|lookup)\b/i.test(query)) priority.unshift('wiki');
	const held: DroppableContextBlock[] = [];
	for (const part of [...parts].sort((a, b) => priority.indexOf(a.id) - priority.indexOf(b.id))) {
		const tokens = countTokens(part.text) + 2;
		if (tokens <= room) room -= tokens;
		else held.push(part.id);
	}
	return held;
}
