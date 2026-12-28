import { worldStateUpdateSchema, type WorldStateUpdate, type WorldStateTimelineEvent } from '$lib/services/ai/tools/schemas';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import { boundCharacterIdentity, type CharacterContinuityConflict } from '../engine/characterContinuity';
import { scoreEntityNameSimilarity } from '../memory/entityResolver';
import { refersToPlayer } from '../turn/gameplayEffects';
import { asRecord } from '../values';
import { assertedSentence, completedAction, hasReceipt, identityKey, named, partyReceipt, proposition, sourceSentence, supportingSentence } from './integrityEvidence';
import { filterOtherChanges, filterPersonalChanges, namedAffiliation, supportedMove, verifiedAgreement, verifiedEvent, verifiedPlace,
	verifyIntroduction, type StoredAgreement } from './integrityChanges';
import { visibleEntity, visibleSource, type SceneScope } from './selection';
import { meterEvidence } from './integrityMechanics';

type SceneEntity = {
	id: string; storyId: string; type: string; name: string; status?: string; visibility?: string;
	serverVersion?: number; sourceEntryIds?: string[]; sourceEventIds?: string[]; sourcePatchIds?: string[];
	state?: Record<string, unknown>; metadata?: Record<string, unknown>; description?: string | null;
};
type Claim = NonNullable<WorldStateTimelineEvent['actor_claims']>[number];
type Character = WorldStateUpdate['characters'][number];
type Memory = NonNullable<Character['eventMemory']>;
type Review = { type: string; name: string; reason: string; entityId?: string; conflicts?: CharacterContinuityConflict[] };
export interface SceneUpdateInput {
	storyId: string;
	narration: string;
	assistantEntryId?: string;
	scope?: SceneScope;
	playerId?: string;
	agreements?: readonly StoredAgreement[];
	update: WorldStateUpdate;
	entities: readonly SceneEntity[];
	aliases?: readonly { storyId: string; entityId: string; alias: string }[];
	events?: readonly { id?: string; serverVersion?: number; storyId: string; status: string; visibility: string; metadata: Record<string, unknown> }[];
	beliefs?: readonly { storyId: string; believerEntityId: string; belief: string }[];
	authoredByGm?: boolean;
}
export interface GuardedSceneUpdate {
	update: WorldStateUpdate;
	warnings: string[];
	reviews: Review[];
	duplicates: number;
}

const strings = (raw: unknown): string[] => Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && !!v.trim()) : [];

/** Unlike a prompt roster, this index also contains offstage and inactive records.
 * A retired name blocks creation without silently putting the actor back in play. */
function registry(input: SceneUpdateInput) {
	const rows = input.entities.filter(row => row.storyId === input.storyId);
	const usable = (row: SceneEntity) => visibleEntity({ ...row, serverVersion: row.serverVersion ?? 0,
		status: row.status ?? 'active', visibility: row.visibility ?? 'player_known' },
		input.storyId, input.scope?.revision ?? Number.MAX_SAFE_INTEGER, input.scope);
	const visible = new Set(rows.filter(usable));
	const ids = new Map(rows.map(row => [row.id, row]));
	const names = new Map<string, Set<SceneEntity>>();
	function add(name: string, row: SceneEntity) {
		const key = identityKey(name);
		if (!key) return;
		if (!names.has(key)) names.set(key, new Set());
		names.get(key)!.add(row);
	}
	for (const row of rows) {
		add(row.name, row);
		for (const alias of strings(row.state?.aliases)) add(alias, row);
	}
	for (const alias of input.aliases ?? []) {
		const row = ids.get(alias.entityId);
		if (row && alias.storyId === input.storyId) add(alias.alias, row);
	}
	function matches(name: string, type?: string) {
		const direct = ids.get(name);
		const found = direct ? [direct] : [...(names.get(identityKey(name)) ?? [])];
		return type ? found.filter(row => row.type === type) : found;
	}
	function resolve(name: string, type?: string, id?: string) {
		const found = name ? matches(name, type) : id ? matches(id, type) : [];
		const row = id ? found.find(row => row.id === id) : found.length === 1 ? found[0] : undefined;
		return row && visible.has(row) ? row : undefined;
	}
	function resemblesActor(name: string) {
		const key = identityKey(name);
		if (!key || key.length > 240) return true;
		for (const [candidate, entities] of names) {
			if (candidate.length > 240 || ![...entities].some(row => row.type === 'character')) continue;
			if (scoreEntityNameSimilarity(candidate, key) >= 0.8) return true;
		}
		return false;
	}
	return { rows: [...visible], resolve, matches, resemblesActor, identify: (name: string) => resolve(name)?.id };
}

/** A holder's own current facts are already known regardless of the visibility
 * of today's event. A witnessed deed, prior belief, and report remain distinct. */
function heldKnowledge(input: SceneUpdateInput, rows: SceneEntity[]) {
	const keys = new Set<string>();
	const key = (id: string, text: string, kind: string, scope: string) =>
		JSON.stringify([id, proposition(text), kind, scope]);
	function record(id: string, text: string, kind: string, scope: string) {
		const value = key(id, text, kind, scope);
		if (keys.has(value) || keys.has(key(id, text, kind, 'holder'))) return false;
		keys.add(value);
		// A personal note has no separate event visibility or sharing modality.
		// Projecting an existing disclosure into it would duplicate that fact.
		keys.add(key(id, text, kind === 'shared' ? 'learned' : kind, 'personal'));
		return true;
	}
	for (const row of input.beliefs ?? []) {
		if (row.storyId !== input.storyId) continue;
		for (const line of row.belief.split('\n').slice(1)) {
			const disclosure = /^(?:NPC learned|Player revealed): (.+)$/.exec(line);
			if (!disclosure) continue;
			for (const text of disclosure[1].split('; ')) record(row.believerEntityId, text, 'learned', 'secret');
		}
	}
	for (const row of rows) {
		if (row.type !== 'character') continue;
		const memory = asRecord(row.state?.eventMemory ?? row.state?.npcEventMemory ?? row.metadata?.eventMemory ?? row.metadata?.npcEventMemory);
		for (const text of strings(row.state?.knownFacts ?? row.metadata?.knownFacts)) {
			// Legacy knownFacts store the result, not how it was received. Either
			// form of disclosure repeats it, actually seeing it is different.
			record(row.id, text, 'learned', 'holder');
			record(row.id, text, 'shared', 'holder');
		}
		for (const [field, kind] of Object.entries({ did: 'did', saw: 'witnessed', knew: 'knew', knows: 'learned' })) {
			for (const text of strings(memory[field])) {
				record(row.id, text, kind, 'holder');
				if (field === 'knows') record(row.id, text, 'shared', 'holder');
			}
		}
	}
	for (const event of input.events ?? []) {
		if (event.storyId !== input.storyId || event.status !== 'committed' || event.metadata.superseded) continue;
		if (!visibleSource({ ...event, id: event.id ?? '', serverVersion: event.serverVersion ?? 0, visibility: undefined },
			input.scope ?? { storyId: input.storyId, revision: Number.MAX_SAFE_INTEGER })) continue;
		const claims = event.metadata.actorClaims;
		for (const raw of Array.isArray(claims) ? claims : []) {
			const claim = asRecord(raw);
			if (typeof claim.text !== 'string' || typeof claim.kind !== 'string') continue;
			for (const id of strings(claim.knownBy)) record(id, claim.text, claim.kind, event.visibility);
		}
	}
	return record;
}

const kinship = /\b(?:wife|husband|spouse|married|wed|sister|brother|sibling|parent|mother|father|daughter|son|child|in[- ]law)\b/i;
const independentIntent = /\b(?:plans? to|intends? to|will|shall|tomorrow|tries to|tried to|attempts? to)\b/i;
const socialQuestion = /\b(?:ask(?:s|ed)?|inquir(?:es|ed)|question(?:s|ed)?)\b/i;
const endOfLife = /\b(?:dies?|died|dead|slain|killed|perishes|perished|executed|breathes? (?:his|her|their) last)\b/i;
const finalDeparture = /\b(?:for good|permanently|never to return|banished|exiled)\b/i;
const directionalMemory = { did: 'did', saw: 'witnessed', knew: 'knew', knows: 'learned' } as const;
// Necessary evidence for proposed predicates prone to inference from proximity
// or a gesture. These words alone never generate an edge.
const relationshipEvidence: Partial<Record<WorldStateUpdate['relationships'][number]['type'], RegExp>> = {
	'allied-with': /\b(?:alliance|ally|allies|allied|unite[sd]?|join(?:s|ed)? forces)\b/i,
	'enemy-of': /\b(?:enemies|enemy|war|feud|hostilities)\b/i,
	'member-of': /\b(?:joins?|joined|member|sworn|swears?|swore|enlists?|enlisted|initiated|inducted|serves?|served)\b/i,
	'leader-of': /\b(?:commands?|leads?|leader|elected|appointed|head|captain|chief)\b/i,
	'part-of': /\b(?:part of|inside|contains?|within|in)\b/i,
	'located-in': /\b(?:inside|located|stands?|lies?|within|in|at)\b/i,
	'serves': /\b(?:serves?|served|sworn|pledge[sd]?|oath)\b/i,
	'created-by': /\b(?:made|crafted|built|created|forged|fashioned)\b/i,
	'triggered-by': /\b(?:triggered|caused|provoked|sparked|because of)\b/i,
};

function substantive(character: Character) {
	return Object.entries(character).some(([key, value]) => {
		if (['name', 'entityId', 'evidence', 'creation_evidence', 'affinity_reason', 'independentActionEvidence', 'independentActionVisibility'].includes(key)) return false;
		if (value === null) return !['description', 'relationship'].includes(key);
		return Array.isArray(value) ? value.length > 0 : value !== undefined;
	});
}

/** Validate the same parsed contract for immediate, deferred and GM proposals.
 * Nothing here creates facts, propagates knowledge or adds inference calls. */
export function guardSceneUpdate(input: SceneUpdateInput): GuardedSceneUpdate {
	const { storyId, narration: prose } = input;
	const warnings: string[] = [];
	const reviews: Review[] = [];
	let duplicates = 0;
	const update = worldStateUpdateSchema.parse(input.update);
	const people = registry(input);
	const players = people.rows.filter(row => row.type === 'character'
		&& (input.playerId ? input.playerId === row.id : isPlayerCharacterRecord(row)));
	const playerNames = players.length === 1 ? [players[0].name, 'you', ...strings(players[0].state?.aliases)
		.filter(name => people.identify(name) === players[0].id)] : [];
	const nameOf = (id: string) => people.resolve(id)?.name ?? (people.matches(id).length ? '' : id);
	const agreements = (input.agreements ?? []).filter(row => visibleSource({ ...row, serverVersion: row.serverVersion ?? 0 },
		input.scope ?? { storyId, revision: Number.MAX_SAFE_INTEGER }));
	let remember: ReturnType<typeof heldKnowledge> | undefined;
	const moves = new Set<string>();
	const introductions = new Set<string>();
	const warn = (reason: string) => { if (!warnings.includes(reason)) warnings.push(reason); };
	function review(type: string, name: string, reason: string, extra: Partial<Review> = {}) {
		warn(reason);
		if (!reviews.some(row => row.name === name && row.type === type && row.reason === reason)) reviews.push({ type, name, reason, ...extra });
	}
	function newKnowledge(id: string, text: string, kind: string, scope: string) {
		remember ??= heldKnowledge(input, people.rows);
		if (remember(id, text, kind, scope)) return true;
		duplicates++;
		return false;
	}
	function receipt(holder: string, kind: Parameters<typeof hasReceipt>[0]['kind'], evidence: string, text: string) {
		if (hasReceipt({ prose, evidence, text, holder, kind, identify: people.identify })) return true;
		warn('Withheld knowledge without an exact, unambiguous receipt in the narration.');
		return false;
	}
	function audience(claim: Claim, scope: string) {
		const ids: string[] = [];
		for (const name of claim.known_by) {
			const actor = people.resolve(name);
			if (!actor || !['character', 'faction'].includes(actor.type)) {
				review('character', name, 'Knowledge recipient is unknown or ambiguous.');
				continue;
			}
			if (receipt(actor.id, claim.kind, claim.evidence, claim.text)
				&& newKnowledge(actor.id, claim.text, claim.kind, scope)) ids.push(actor.id);
		}
		return ids;
	}
	function parties(change: { known_by?: string[]; evidence?: string }) {
		if (!change.known_by) return;
		const ids = new Set<string>();
		for (const name of change.known_by) {
			const actor = people.resolve(name);
			if (!actor || !['character', 'faction'].includes(actor.type)) {
				review('character', name, 'Change recipient is unknown or ambiguous.');
			} else if (change.evidence && partyReceipt(change.evidence, actor.id, people.identify)) ids.add(actor.id);
			else warn('Withheld receipt of a change without a named participant or witness.');
		}
		if (ids.size) change.known_by = [...ids];
		else delete change.known_by;
	}

	// Claims are authoritative for new disclosures. Reserve them before looking
	// at the same proposition in a character memory or conversation.
	const disclosures = new Map<string, Claim[]>();
	update.timeline_events = update.timeline_events.filter(event => {
		const claims = event.actor_claims ?? [];
		if (claims.length) {
			if (event.status !== 'committed') return false;
			event.actor_claims = claims.flatMap(claim => {
				const known_by = audience(claim, event.visibility);
				return known_by.length ? [{ ...claim, known_by }] : [];
			});
			if (!event.actor_claims.length) return false;
			// A guessed event title/body must never upgrade a speaker's report.
			event.description = [...new Set(event.actor_claims.map(claim => claim.evidence))].join('\n');
			event.title = 'Attributed disclosure';
			event.reason = null;
			event.memory_impact = {};
			if (!['reveal', 'rumor'].includes(event.type)) event.type = 'reveal';
			event.actor_names = event.actor_names.filter(name => named(event.description, nameOf(name)));
			event.target_names = event.target_names.filter(name => named(event.description, nameOf(name)));
			event.faction_names = event.faction_names.filter(name => named(event.description, nameOf(name)));
			if (event.location_name && !named(event.description, nameOf(event.location_name))) event.location_name = null;
			const signature = JSON.stringify([event.type, event.title, event.description, event.visibility]);
			const previous = disclosures.get(signature);
			if (previous) {
				event.actor_claims = event.actor_claims.filter(claim => {
					const existing = previous.find(other => other.kind === claim.kind && other.text === claim.text && other.evidence === claim.evidence);
					if (existing && existing.known_by.length + claim.known_by.length <= 4) existing.known_by.push(...claim.known_by);
					else if (previous.length < 3) previous.push(claim);
					else return true;
					return false;
				});
				if (!event.actor_claims.length) return false;
			}
			disclosures.set(signature, event.actor_claims);
		} else {
			const passage = event.description || event.title;
			const question = socialQuestion.test(passage) && sourceSentence(prose, passage) === passage;
			if (!verifiedEvent(event, prose, nameOf) || (!question && !assertedSentence(prose, passage))) {
				warn('Withheld an event without a direct narration source.');
				return false;
			}
			if (question) {
				if (event.status !== 'committed' || !['reveal', 'rumor'].includes(event.type)) return false;
				event.title = 'Question asked';
				event.description = passage;
				event.reason = null;
				event.memory_impact = {};
			}
			if ((event.status === 'scheduled' || event.status === 'due')
				&& (!independentIntent.test(passage) || (event.delay_turns === null && event.due_turn === null && !event.world_time))) {
				warn('Withheld an uncommitted or undated future event.');
				return false;
			}
		}
		return true;
	});

	update.characters = update.characters.filter(character => {
		const row = people.resolve(character.name, 'character', character.entityId);
		if (!row) {
			if (character.entityId || people.matches(character.name).length || people.resemblesActor(character.name)
				|| !verifyIntroduction(character, prose, !!input.authoredByGm)) {
				review('character', character.name || character.entityId || '', 'Character needs review before creation or reassignment.');
				return false;
			}
			const key = identityKey(character.name);
			if (introductions.has(key)) { duplicates++; return false; }
			if ([...introductions].some(previous => scoreEntityNameSimilarity(previous, key) >= 0.8)) {
				review('character', character.name, 'Possible variant of another introduction in this turn.');
				return false;
			}
			introductions.add(key);
			// The existing introduction rules still apply. A new character cannot
			// supply their own aliases or attest to prior knowledge by being added.
			character.aliases = [];
			delete character.eventMemory;
		} else {
			character.entityId = row.id;
			character.name = row.name;
			const patch = { ...character, speechStyle: character.speechStyle ?? character.speech_style };
			const { conflicts } = boundCharacterIdentity({
				storyId, entityId: row.id, names: [row.name, ...strings(row.state?.aliases)],
				current: { ...row.state, description: row.description }, patch,
				sources: [{ storyId, id: input.assistantEntryId ?? '', content: prose }],
			});
			if (conflicts.length) review('character', row.name, 'Enduring identity changes require review.', { entityId: row.id, conflicts });
			character.aliases = [];
			character.traits = [];
			character.description = null;
			for (const field of ['appearance', 'personality', 'rank', 'background', 'speechStyle', 'speech_style', 'developments'] as const) delete character[field];
			if (character.eventMemory) {
				const memory = character.eventMemory;
				for (const field of Object.keys(directionalMemory) as (keyof Memory)[]) {
					const kind = directionalMemory[field];
					memory[field] = memory[field].filter(text => receipt(row.id, kind, character.evidence || text, text)
						&& newKnowledge(row.id, text, kind, 'personal'));
				}
				if (!Object.values(memory).some(values => values.length)) delete character.eventMemory;
			}
		}
		const evidence = character.status ? supportingSentence(prose, character.evidence, span =>
			!!completedAction(prose, span) && named(span, character.name)
			&& (character.status === 'deceased' ? endOfLife : finalDeparture).test(span)) : null;
		if (character.status) {
			const marker = character.status === 'deceased' ? endOfLife : character.status === 'departed' ? finalDeparture : undefined;
			const subject = evidence && marker ? evidence.split(marker, 1)[0]
				.replace(/\b(?:(?:has|is|was|had|been|finally|leaves?|left|departs?|departed)\s*)+$/i, '') : '';
			if (!marker || !evidence || identityKey(subject) !== identityKey(character.name)) delete character.status;
		}
		if (character.lastIndependentAction) {
			const quote = character.independentActionEvidence!;
			if (supportedMove(prose, character.name, character.lastIndependentAction, quote)) {
				moves.add(proposition(character.lastIndependentAction));
				moves.add(proposition(quote));
				moves.add(proposition(sourceSentence(prose, quote)!));
			} else {
				delete character.lastIndependentAction;
				delete character.independentActionEvidence;
				warn('Withheld an unsupported independent action.');
			}
		}
		const affinity = character.affinity_delta;
		filterPersonalChanges(character, prose, playerNames, !!input.authoredByGm, !!character.lastIndependentAction);
		if (affinity && !character.affinity_delta) warn('Withheld affinity without an explicit, evidenced change toward the player.');
		if (character.faction_evidence) character.faction_evidence = character.faction_evidence.filter(item =>
			namedAffiliation(prose, item.quote, character.name, item.faction));
		character.faction_tags = character.faction_tags.filter(name => character.faction_evidence?.some(item => item.faction === name));
		return substantive(character);
	});
	update.timeline_events = update.timeline_events.filter(event =>
		!moves.has(proposition(event.description || event.title)) && !moves.has(proposition(event.title)));
	update.conversations = update.conversations.filter(conversation => {
		const actor = people.resolve(conversation.npcName, 'character');
		if (!actor) {
			review('character', conversation.npcName, 'Conversation holder needs an unambiguous identity.');
			return false;
		}
		const keep = (text: string) => receipt(actor.id, 'learned', conversation.topicSummary, text)
			&& newKnowledge(actor.id, text, 'learned', 'personal');
		conversation.npcLearned = conversation.npcLearned.filter(keep);
		conversation.playerRevealed = conversation.playerRevealed.filter(keep);
		conversation.npcName = actor.id;
		conversation.emotionalShift = null;
		return Boolean(conversation.npcLearned.length || conversation.playerRevealed.length);
	});

	update.locations = update.locations.filter(place => {
		if (!verifiedPlace(place, prose)) return false;
		const matches = people.matches(place.name, 'location');
		const region = place.region?.trim();
		const scoped = region && named(prose, region) ? matches.filter(row =>
			identityKey(String(row.state?.region ?? '')) === identityKey(region) || named(row.name, region)) : [];
		const row = people.resolve(place.name, 'location', place.entityId ?? (scoped.length === 1 ? scoped[0].id : undefined));
		if (row && (!region || (!scoped.length && !row.state?.region) || scoped.includes(row))) {
			place.entityId = row.id;
			place.name = row.name;
			return true;
		}
		if (!place.entityId && !matches.length) return true; // hierarchical header resolver
		review('location', place.name, 'Place needs an unambiguous identity or scoped location ID.');
		return false;
	});
	update.relationships = update.relationships.filter(link => {
		const predicate = relationshipEvidence[link.type];
		const office = link.type === 'member-of' || link.type === 'leader-of';
		if (input.authoredByGm || ['related-to', 'knows-about', 'owns'].includes(link.type)
			|| (office && (!people.resolve(link.sourceName, 'character') || !people.resolve(link.targetName, 'faction') || link.bidirectional))
			|| (link.type === 'member-of' && !namedAffiliation(prose, link.evidence ?? '', link.sourceName, link.targetName))
			|| kinship.test(link.label ?? '') || (predicate && !predicate.test(link.evidence ?? ''))
			|| !completedAction(prose, link.evidence) || ![link.sourceName, link.targetName].every(name =>
				people.resolve(name) && named(link.evidence ?? '', name))) {
			warn('Withheld a direct GM, inferred or ungrounded relationship.');
			return false;
		}
		if (link.label && !named(link.evidence ?? '', link.label)) link.label = null;
		parties(link);
		return true;
	});
	update.agreements = update.agreements.filter(change => {
		if (verifiedAgreement(change, prose, storyId, agreements, nameOf, !!input.authoredByGm)) {
			parties(change);
			return true;
		}
		warn('Withheld an agreement change without exact narration evidence.');
		return false;
	});
	// Resolve names before the gameplay writer calculates occurrence keys. The
	// same cost named by ID, actor alias or "player" must debit only once.
	function effectActor(name?: string, id?: string) {
		if (name && refersToPlayer(name)) {
			return players.length === 1 && (!id || id === players[0].id) ? players[0] : undefined;
		}
		return people.resolve(name ?? '', 'character', id);
	}
	for (const effect of update.effects) {
		if ('scope' in effect && effect.scope === 'campaign') continue;
		const actor = effectActor(effect.target, effect.entityId);
		if (actor) { effect.entityId = actor.id; effect.target = actor.name; }
		if (effect.op === 'item_transfer') {
			const recipient = effectActor(effect.to, effect.toEntityId);
			if (recipient) { effect.toEntityId = recipient.id; effect.to = recipient.name; }
		}
		if ('item' in effect) {
			const item = people.resolve(effect.item, 'item', effect.itemId);
			if (item) effect.itemId = item.id;
		}
	}
	filterOtherChanges(update, prose, playerNames);
	update.meter_changes = update.meter_changes.filter(meter => meterEvidence(prose, meter));
	return { update, warnings, reviews, duplicates };
}
