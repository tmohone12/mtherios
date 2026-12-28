import { memoryQueryTokens } from '$lib/server/memory/ranking';
import { loreKinship, loreSocial } from '$lib/contracts/loreRelationships';
import { compileSceneLinks, datedSources, type SceneGraphInput, type SceneLink, type ScenePathEdge } from './graphRecords';

export { reviewedLinkInputSchema, reviewedLinkSchema, sceneGraphSourceEntryIds } from './graphRecords';
export type { GraphReview, ReviewedLinkInput, ReviewedLink, SceneGraphInput, SceneLink, ScenePathEdge } from './graphRecords';

export interface SceneGraphQuery {
	actorId: string;
	seedId: string;
	position: number;
	topics: readonly string[];
	targetIds?: readonly string[];
	/** Omit for a single actor's own graph. An empty list represents an
	 * unconfirmed audience with no permission to introduce relationships. */
	relationshipAudienceIds?: readonly string[];
	maxChars?: number;
	limit?: number;
}
export interface ScenePath {
	sourceId: string;
	targetId: string;
	predicate: ScenePathEdge['predicate'] | 'sibling-in-law';
	label: string;
	edges: ScenePathEdge[];
	text: string;
	reason: string;
}

const kin = new Set<string>(loreKinship);
const social = new Set<string>(loreSocial);
export function relationshipAudienceAllows(edge: SceneLink, recipients?: readonly string[]) {
	// Native beliefs and witnessed claim receipts belong to a single holder.
	// Reviewed assertions, including a manually mapped claim, are separate.
	return edge.predicate === 'belief' || edge.id.startsWith('db:claim:') || recipients === undefined
		|| recipients.length > 0 && recipients.every(id => edge.audienceIds.includes(id));
}
const familyTopics = new Set(['family', 'kin', 'kinship', 'inlaw', 'law', 'sister', 'brother', 'sibling', 'related']);
const obligationTopics = new Set(['agreement', 'obligation', 'promise', 'oath', 'pledge', 'wedding', 'marriage', 'rite', 'ritual', 'vow']);
const charterTopics = new Set(['charter', 'ships', 'ship', 'anchorage', 'truce', 'port', 'duty', 'duties', 'seal', 'harbor', 'treaty']);
const fanout = 16;
const other = (edge: SceneLink, id: string) => edge.sourceId === id ? edge.targetId : edge.sourceId;
const identified = (edge: SceneLink): ScenePathEdge => ({
	id: edge.id, sourceId: edge.sourceId, targetId: edge.targetId, predicate: edge.predicate,
	recordedRevision: edge.recordedRevision, fromPosition: edge.fromPosition, evidence: { ...edge.evidence },
});
const scoreOrder = (a: { score: number; recent: number; id: string }, b: { score: number; recent: number; id: string }) =>
	b.score - a.score || b.recent - a.recent || a.id.localeCompare(b.id);

export function relationLabel(predicate: ScenePath['predicate'], gender: unknown) {
	if (predicate !== 'sibling-in-law') return predicate;
	if (gender === 'female' || gender === 'woman') return 'sister-in-law';
	if (gender === 'male' || gender === 'man') return 'brother-in-law';
	return predicate;
}

/** A per-snapshot, bidirectional projection. There is no graph write path or
 * cache across revisions. Only query results are safe to put in a turn packet. */
export function buildSceneGraph(input: SceneGraphInput) {
	const graph = indexSceneGraph(input);
	const dated = datedSources(input);
	if (!dated) return graph;
	return { ...graph, query(request: SceneGraphQuery) {
		const at = request.position;
		if (!Number.isSafeInteger(at) || at < 0 || (dated.position != null && at >= dated.position)) return graph.query(request);
		return indexSceneGraph({ ...dated, position: at }).query(request);
	} };
}

function indexSceneGraph(input: SceneGraphInput) {
	const cutoff = input.position;
	const { nodes, links, review } = compileSceneLinks(input);
	const adjacent = new Map<string, SceneLink[]>();
	for (const edge of links) {
		for (const node of [edge.sourceId, edge.targetId]) {
			if (!adjacent.has(node)) adjacent.set(node, []);
			adjacent.get(node)!.push(edge);
		}
	}
	const name = (id: string) => nodes.get(id)?.name ?? id;

	function query(request: SceneGraphQuery) {
		const { seedId, actorId, position } = request;
		const budget = Math.max(0, Math.min(4096, request.maxChars ?? 1100)) || 0;
		const limit = Math.max(0, Math.min(12, request.limit ?? 6)) || 0;
		const excluded = { inaccessible: 0, irrelevant: 0, fanout: 0, duplicate: 0, budget: 0 };
		const result = { paths: [] as ScenePath[], excluded, chars: 0 };
		if (!nodes.has(actorId) || !nodes.has(seedId) || !Number.isSafeInteger(position) || position < 0
			|| (cutoff != null && position > cutoff)) return result;
		const words = new Set(request.topics.flatMap(topic => topic.toLowerCase().split(/\s+/)));
		const targets = new Set(request.targetIds);
		const family = [...words].some(word => familyTopics.has(word));
		const obligations = [...words].some(word => obligationTopics.has(word));
		const charter = [...words].some(word => charterTopics.has(word));
		const addressed = (id: string) => targets.has(id) || (nodes.has(id) && memoryQueryTokens(name(id)).some(word => words.has(word)));
		const visited = new Map<string, SceneLink[]>();
		const ranks = new Map<SceneLink, number>();

		// Verify the receipt and dates *before* matching a name or topic and
		// before imposing any limit. Invisible edges cannot crowd out a route.
		function neighbors(node: string) {
			const prior = visited.get(node);
			if (prior) return prior;
			const candidates = [];
			for (const edge of adjacent.get(node) ?? []) {
				if (edge.fromPosition > position || (edge.untilPosition != null && edge.untilPosition <= position)
					|| !edge.audienceIds.includes(actorId) || !relationshipAudienceAllows(edge, request.relationshipAudienceIds)) {
					excluded.inaccessible++;
					continue;
				}
				const topics = new Set([...edge.topics.map(s => s.toLowerCase()), ...memoryQueryTokens(edge.text)]);
				const matches = [...topics].filter(word => words.has(word)).length;
				ranks.set(edge, matches);
				const score = (addressed(other(edge, node)) ? 80 : 0) + 8 * Math.min(matches, 6)
					+ (kin.has(edge.predicate) || (charter && ['heads', 'beneficiary', 'covers'].includes(edge.predicate)) ? 5 : 0);
				candidates.push({ edge, score, recent: edge.fromPosition, id: edge.id });
			}
			excluded.fanout += Math.max(0, candidates.length - fanout);
			const top = candidates.sort(scoreOrder).slice(0, fanout).map(item => item.edge);
			visited.set(node, top);
			return top;
		}

		const candidates: Array<{ path: ScenePath; score: number; recent: number; id: string; direction: string }> = [];
		function add(route: SceneLink[], targetId: string, derived?: 'sibling-in-law') {
			if (targetId === seedId) return;
			const last = route[route.length - 1];
			const reverse = last.targetId === seedId;
			const predicate = derived ?? (reverse && last.predicate === 'parent' ? 'child'
				: reverse && last.predicate === 'child' ? 'parent' : last.predicate);
			const matches = ranks.get(last) ?? 0;
			const direct = addressed(targetId);
			if (!matches && !direct && !kin.has(predicate) && !social.has(predicate) && !(derived && family)
				&& !(route.length === 3 && charter) && words.size > 0) {
				excluded.irrelevant++; return;
			}
			const label = relationLabel(predicate, nodes.get(targetId)?.gender);
			const names = predicate === 'parent' || predicate === 'child' ? name(seedId) + ' is ' + name(targetId) + '’s ' + label
				: kin.has(predicate) || derived ? name(targetId) + ' is ' + name(seedId) + '’s ' + label
				: predicate === 'claim' || predicate === 'belief' ? name(last.sourceId) + ' (' + predicate + ')'
				: predicate === 'party' ? name(last.sourceId) + ' (agreement)'
				: predicate === 'beneficiary' ? name(last.sourceId) + ' (beneficiary)'
				: predicate === 'covers' ? name(route.length === 3 ? route[1].sourceId : last.sourceId) + ' charter covers ' + name(targetId)
				: name(last.sourceId) + ' → ' + name(last.targetId) + ' (' + label + ')';
			const handles = route.map(edge => edge.evidence.kind === 'author'
				? 'author ' + edge.id + '@' + edge.fromPosition : edge.evidence.id + '@' + edge.fromPosition).join(' → ');
			const details = derived ? '' : last.text;
			const text = names + (details ? ': ' + details : '') + ' [' + handles + ']';
			const reason = derived ? 'spouse and sibling' : route.length === 3 ? 'office, beneficiary and covered place'
				: direct ? 'named target' : matches ? 'shared topic' : 'direct evidence';
			const path = { sourceId: seedId, targetId, predicate, label, edges: route.map(identified), text, reason };
			const score = (direct ? 80 : 0) + Math.min(6, matches) * 8 + (derived || route.length === 3 ? 10 : 0)
				+ (kin.has(predicate) ? 4 : predicate === 'belief' ? 0 : 1);
			candidates.push({ path, score, recent: last.fromPosition, id: JSON.stringify(route.map(r => r.id)),
				direction: JSON.stringify([last.sourceId, last.targetId]) });
		}

		for (const first of neighbors(seedId)) {
			const via = other(first, seedId);
			add([first], via);
			// The only kinship rule is spouse → sibling and the reverse walk.
			// A promise remains its owner's, even when shown in a two-step path.
			if (first.predicate === 'spouse' || first.predicate === 'sibling') {
				if (!family && !obligations && !targets.size && !words.size) continue;
				for (const second of neighbors(via)) {
					const end = other(second, via);
					if (end === seedId) continue;
					if ((first.predicate === 'spouse' && second.predicate === 'sibling')
						|| (first.predicate === 'sibling' && second.predicate === 'spouse')) {
						if (family || addressed(end)) add([first, second], end, 'sibling-in-law');
					} else if (second.sourceId === via && ['party', 'promised', 'boundary'].includes(second.predicate)
						&& (obligations || ranks.get(second))) add([first, second], end);
				}
			}
			if (!charter || first.predicate !== 'heads' || first.sourceId !== seedId) continue;
			for (const second of neighbors(via)) {
				if (second.sourceId !== via || second.predicate !== 'beneficiary') continue;
				for (const third of neighbors(second.targetId)) {
					if (third.sourceId !== second.targetId || third.predicate !== 'covers') continue;
					if (targets.size && !addressed(third.targetId)) continue;
					add([first, second, third], third.targetId);
				}
			}
		}

		const seen = new Set<string>();
		const perDirection = new Map<string, number>();
		for (const { path, direction } of candidates.sort(scoreOrder)) {
			const end = path.edges[path.edges.length - 1];
			// Two author decisions share the empty transcript span. Their independent
			// proof IDs distinguish e.g. two different custom links on one pair.
			const identity = end.evidence.kind === 'author'
				? JSON.stringify([path.predicate, direction, 'author', end.evidence.id])
				: JSON.stringify([path.predicate, direction, end.evidence.entryId, end.evidence.start, end.evidence.end]);
			if (seen.has(identity)) { excluded.duplicate++; continue; }
			const cost = path.text.length + Number(result.paths.length > 0);
			const count = perDirection.get(direction) ?? 0;
			if (result.paths.length >= limit || result.chars + cost > budget || count >= 3) { excluded.budget++; continue; }
			seen.add(identity);
			perDirection.set(direction, count + 1);
			result.paths.push(path);
			result.chars += cost;
		}
		return result;
	}
	// Rebuild diagnostics are detached from the access-controlled adjacency lists.
	return { query, links: structuredClone(links), review };
}
