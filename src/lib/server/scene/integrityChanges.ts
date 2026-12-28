import { isCurrentAgreement, resolveAgreementTarget } from '$lib/contracts/agreements';
import type { WorldStateTimelineEvent, WorldStateUpdate } from '$lib/services/ai/tools/schemas';
import { assertedSentence, bindingAgreement, completedAction, directEvidence, identityKey, named, proposition,
	sourceSentence, supportingSentence } from './integrityEvidence';

export type StoredAgreement = { storyId: string; id: string; status: string; category: string; parties: string[]; terms: string;
	serverVersion?: number; secrecy?: string; metadata?: Record<string, unknown> };
type Agreement = WorldStateUpdate['agreements'][number];
type Character = WorldStateUpdate['characters'][number];
const scopeWords = /\b(?:if|unless|until|provided|when|except|only|after|before)\b/i;
const marriage = /\b(?:married|marries|wed|weds|became (?:spouses|husband and wife)|exchanged (?:their )?wedding vows)\b/i;
const resolution: Record<Exclude<Agreement['action'], 'create'>, RegExp> = {
	fulfill: /\b(?:fulfill?ed|fulfills?|honou?r(?:ed|s)?|complete[sd]?|perform(?:s|ed)?|deliver(?:s|ed)?|return(?:s|ed)?|repays?|repaid|paid|kept|keeps?|settle[sd]?|discharge[sd]?|carried out|carries out)\b/i,
	break: /\b(?:breaks?|broke|broken|breach(?:es|ed)?|violat(?:e[sd]?|ion)|reneged|repudiat(?:e[sd]?|ion)|default(?:s|ed)?)\b/i,
	expire: /\b(?:expir(?:e[sd]?|y|ation)|lapse[sd]?|runs? out|ran out|elapsed)\b/i,
	annul: /\b(?:annul(?:s|led|ment)?|void(?:s|ed)?|dissolve[sd]?|revoke[sd]?|cancel(?:s|led|ed)?|rescinds?|rescinded)\b/i,
	supersede: /\b(?:supersede[sd]?|replace[sd]?|in place of|substitute[sd]?|instead of)\b/i,
	update: /\b(?:amend(?:s|ed)?|chang(?:es?|ed)|revise[sd]?|renew(?:s|ed)?|extend(?:s|ed)?|renegotiate[sd]?|agree[sd]?)\b/i,
};

/** A matching document ID identifies the object, never the fulfillment itself.
 * Require the act, a party and distinctive terms of that particular obligation. */
function addresses(agreement: StoredAgreement, sentence: string, nameOf: (id: string) => string) {
	const parties = agreement.parties.map(nameOf);
	if (!parties.some(name => named(sentence, name))) return false;
	const common = /^(?:a|an|and|in|on|at|the|of|for|with|to|from|by|before|after|shall|will|that|must|his|her|their|this|agrees?|agreed|swore|sworn|vowed|promises?|promised|agreement|accord|pact|contract|oath)$/;
	const keywords = [...new Set(identityKey(agreement.terms).split(' ').filter(word =>
		word.length > 2 && !common.test(word) && !parties.some(party => named(party, word))))];
	const hits = keywords.filter(word => named(sentence, word) || named(sentence, word + 's') || named(sentence, word + 'ed'));
	return keywords.length > 0 && hits.length >= Math.min(keywords.length, 2);
}

export function verifiedAgreement(change: Agreement, prose: string, storyId: string, stored: readonly StoredAgreement[],
	nameOf: (id: string) => string, gm: boolean) {
	const previous = change.action === 'create' ? undefined : resolveAgreementTarget([...stored], storyId, change);
	if (change.action !== 'create' && (!previous || !isCurrentAgreement(previous))) return false;
	const quote = supportingSentence(prose, change.evidence ?? (gm ? change.reason : undefined), candidate => {
		if (!bindingAgreement(prose, { ...change, evidence: candidate })) return false;
		if (change.action !== 'create' && (!resolution[change.action].test(candidate)
			|| !previous || !addresses(previous, candidate, nameOf))) return false;
		if (change.action === 'create' || change.action === 'update') {
			if (change.action === 'create' && (!change.terms || !change.category || !change.parties.length)) return false;
			if (change.terms && !named(candidate, change.terms)) return false;
			if (change.parties.some(name => !named(candidate, nameOf(name)))) return false;
			if (change.category === 'marriage' && !marriage.test(candidate)) return false;
			const qualifier = scopeWords.exec(candidate);
			if (qualifier && !named(change.terms ?? '', candidate.slice(qualifier.index))) return false;
		}
		return true;
	});
	if (!quote) return false;
	if (previous) change.id = previous.id;
	if (quote.length >= 12 && quote.length <= 1200) change.evidence = quote;
	if (change.reason && !named(quote, change.reason)) change.reason = null;
	change.consequences = change.consequences.filter(text => named(quote, text));
	return true;
}

const kinship = /\b(?:wife|husband|spouse|married|wed|sister|brother|sibling|parent|mother|father|daughter|son|child|in[- ]law)\b/i;
const agency = {
	currentGoal: /\b(?:aims?|wants?|goal|seeks?|plans?|intends?|needs?|decide[sd]?)\b/i,
	currentPlan: /\b(?:plans?|intends?|will|prepares?|decide[sd]?|resolve[sd]?)\b/i,
	nextOpportunity: /\b(?:chance|opportunity|next|when|until|tomorrow)\b/i,
	constraint: /\b(?:cannot|can't|unable|must|forbidden|limited|blocked|prevented|bound)\b/i,
};
const dress = /\b(?:wears?|wearing|wore|dons?|donned|dressed|clad|puts? on|changes? into|changed into|removes?|takes? off|in (?:a|the|her|his|their))\b/i;
const present = /\b(?:arrives?|arrived|enters?|entered|appears?|sits?|stands?|remains?|joins?|joined|returns?|returned|present|here|walks? in)\b/i;
const absent = /\b(?:leaves?|left|gone|vanish(?:es|ed)?|exits?|exited|departs?|departed|withdraws?|withdrew|walks? out|absent)\b/i;
const partyJoin = /\b(?:joins?|joined|enlists?|enlisted|travels? with|accompanies|accompanied|comes? with)\b/i;
const partyName = /\b(?:party|company|group|expedition|retinue|crew|entourage|companions?)\b/i;
const attitude = /^(?:now |finally |no longer |begins? to |starts? to )?(trusts?|trusted|distrusts?|mistrusts?|loves?|hates?|forgives?|forgave|respects?|respected|resents?) (.+)$/i;
const negativeAttitude = /^(?:distrust|mistrust|hate|resent)/;

/** Match an actor as subject. A bystander before a comma or the subject of a
 * perception is not the actor of the subsequent clause. */
function predicate(sentence: string, actor: string) {
	const key = identityKey(actor) + ' ';
	const words = identityKey(sentence).replace(/^(?:then|finally|now) /, '');
	return words.startsWith(key) ? words.slice(key.length) : '';
}

export function supportedMove(prose: string, actor: string, action: string, quote: string) {
	const request = /^(?:asks?|asked|tells?|told|instructs?|instructed)\b/.test(predicate(quote, actor));
	const sentence = request ? assertedSentence(prose, quote) : completedAction(prose, quote);
	if (!sentence || !quote.includes(action) || !named(quote, actor)) return false;
	const did = predicate(sentence, actor);
	if (!did || /^(?:sees?|saw|watches?|watched|hears?|heard|knows?|suspects?|wants?|promises?|promised|vows?|swears?|agrees?|agreed|prepares? to|about to|was going to)\b/i.test(did)) return false;
	const excerpt = identityKey(action);
	return excerpt.length > 0 && [did, identityKey(sentence)].some(text => text === excerpt || text.startsWith(excerpt + ' '));
}

export function namedAffiliation(prose: string, quote: string, name: string, faction: string) {
	const sentence = completedAction(prose, quote);
	if (!sentence || !named(quote, name) || !named(quote, faction)) return false;
	const verb = predicate(sentence, name);
	return /^(?:joins?|joined|(?:is |was )?(?:a )?(?:member|sworn|initiated|inducted)|swears?|swore|enlists?|enlisted|serves?|served|a \w+ sworn)\b/.test(verb)
		&& named(verb, faction);
}

export function verifyIntroduction(actor: Character, prose: string, gm: boolean) {
	if (!gm && !actor.creation_evidence) return false;
	const quote = supportingSentence(prose, actor.creation_evidence, span =>
		!!assertedSentence(prose, span) && named(span, actor.name) && span.length >= 12 && span.length <= 1200);
	if (!quote) return false;
	// Preserve the underlying creation policy. Only replace an unsupported
	// supplied description with its real introduction, never create one from a
	// passing name when the model supplied no identifying description at all.
	if (actor.description && !named(quote, actor.description)) actor.description = quote;
	actor.traits = actor.traits.filter(trait => named(quote, trait));
	for (const field of ['appearance', 'personality', 'rank', 'background', 'speechStyle', 'speech_style'] as const) {
		if (actor[field] && !named(quote, actor[field])) delete actor[field];
	}
	delete actor.developments;
	return true;
}

export function verifiedPlace(place: WorldStateUpdate['locations'][number], prose: string) {
	const shown = supportingSentence(prose, undefined, sentence => !!completedAction(prose, sentence) && named(sentence, place.name)
		&& (!place.current || /^\[/.test(sentence) || /\b(?:enters?|entered|arrives?|arrived|reaches?|reached|travels?|moves?|moved|crosses|crossed|now in|now at)\b/i.test(sentence)));
	if (!shown) return false;
	if (place.description && !named(shown, place.description)) place.description = null;
	if (place.connections) place.connections = place.connections.filter(connection =>
		named(shown, connection.targetName) && (!connection.direction || named(shown, connection.direction))
		&& (!connection.travelTimeMinutes || named(shown, connection.travelTimeMinutes + ' minutes')));
	return true;
}

export function filterPersonalChanges(actor: Character, prose: string, playerNames: string[], gm: boolean, movement: boolean) {
	const source = actor.evidence ?? actor.creation_evidence;
	function support(value: string | null | undefined, check: (verb: string) => boolean, possible = false, quote = source) {
		return supportingSentence(prose, quote, span => {
			const sentence = possible ? directEvidence(prose, span) : completedAction(prose, span);
			const verb = sentence && predicate(sentence, actor.name);
			return Boolean(verb && check(verb) && (!value || (named(span, value) && named(verb, value))));
		});
	}
	if (actor.affinity_delta) {
		const quote = source ?? (gm && actor.affinity_reason && sourceSentence(prose, actor.affinity_reason) ? actor.affinity_reason : undefined);
		const valid = support(null, verb => {
			const match = attitude.exec(verb);
			if (!match || !/\b(?:more|less|now|no longer|forgives?|forgave|finally|begins?|starts?)\b/.test(verb)) return false;
			if (!playerNames.some(name => (match[2] + ' ').startsWith(identityKey(name) + ' '))) return false;
			const negative = negativeAttitude.test(match[1]) !== /\b(?:less|no longer)\b/.test(verb);
			return negative === (actor.affinity_delta! < 0);
		}, false, quote);
		if (!valid) { delete actor.affinity_delta; delete actor.affinity_reason; }
		else actor.affinity_reason = valid.slice(0, 500);
	} else { delete actor.affinity_delta; delete actor.affinity_reason; }
	if (actor.relationship && (kinship.test(actor.relationship) || !support(actor.relationship,
		verb => playerNames.some(player => named(verb, player))))) actor.relationship = null;
	for (const key of ['emotionalState', 'emotional_state'] as const) {
		const value = actor[key];
		if (value && !support(value, verb => verb.replace(/^(?:is|feels?|felt|was|becomes?|became|grows?|grew|seems?) (?:now )?/, '') !== verb
			&& verb.replace(/^(?:is|feels?|felt|was|becomes?|became|grows?|grew|seems?) (?:now )?/, '').startsWith(identityKey(value)))) delete actor[key];
	}
	if (actor.presentation && !support(actor.presentation, verb => dress.test(verb))) delete actor.presentation;
	for (const key of ['currentLocation', 'current_location'] as const) {
		if (actor[key] && !support(actor[key], verb => present.test(verb) || /\b(?:at|in|inside|reaches|reached)\b/.test(verb))) delete actor[key];
	}
	for (const key of ['currentAction', 'current_action'] as const) {
		const value = actor[key];
		if (value && !support(value, verb => (verb + ' ').startsWith(identityKey(value) + ' '))) delete actor[key];
	}
	if (actor.present != null && !support(null, verb => (actor.present ? present : absent).test(verb))) delete actor.present;
	if (actor.party_member != null && !support(null, verb => (actor.party_member ? partyJoin : absent).test(verb)
		&& (partyName.test(verb) || playerNames.some(name => named(verb, name))))) delete actor.party_member;
	if (actor.party_role != null && (actor.party_member !== true || kinship.test(actor.party_role)
		|| !support(actor.party_role, verb => partyJoin.test(verb)))) delete actor.party_role;
	actor.goals = actor.goals.filter(value => Boolean(support(value, verb => agency.currentGoal.test(verb), true)));
	actor.pressures = actor.pressures.filter(value => Boolean(support(value, verb => agency.constraint.test(verb), true)));
	for (const field of Object.keys(agency) as (keyof typeof agency)[]) {
		const value = actor[field];
		if (value && !support(value, verb => agency[field].test(verb), true)) delete actor[field];
	}
	// Null clears only an intent whose change is actually in this scene.
	if (!movement && !support(null, verb => /\b(?:complete[sd]?|finish(?:es|ed)?|abandon(?:s|ed)?|drop(?:s|ped)?|give[sn]? up|gave up|cancel(?:s|led|ed)?|no longer|instead)\b/.test(verb), true)) {
		for (const field of ['currentGoal', 'currentPlan', 'nextOpportunity', 'constraint', 'lastIndependentAction'] as const) {
			if (actor[field] === null) delete actor[field];
		}
	}
}

const eventVerbs: Partial<Record<WorldStateTimelineEvent['type'], RegExp>> = {
	marriage, alliance: /\b(?:ally|allied|alliance|allies|join(?:ed|s)? forces)\b/i,
	death: /\b(?:dies?|died|dead|slain|killed|perishes|perished|executed)\b/i,
	injury: /\b(?:injur(?:y|ies|ed)|hurt|wound(?:ed|s)?|bleed(?:s|ing)?|cut|stab(?:bed|s)?|burn(?:s|ed)?|broke|broken)\b/i,
	betrayal: /\b(?:betray(?:s|ed|al)?|treason|defect(?:s|ed)?|turn(?:s|ed)? against|double-cross(?:es|ed)?)\b/i,
	agreement: /\b(?:agree[sd]?|sign(?:s|ed)?|swears?|swore|ratif(?:y|ied|ies)|pact|oath|pledge[sd]?|treaty|vow(?:s|ed)?)\b/i,
	relationship_shift: /\b(?:trusts?|distrusts?|enemies|rivals?|forgive[sn]?|forgave|allies|reconcile[sd]?)\b/i,
};

export function verifiedEvent(event: WorldStateTimelineEvent, prose: string, nameOf: (name: string) => string) {
	const passage = event.description || event.title;
	const sentence = sourceSentence(prose, passage);
	if (!sentence) return false;
	if ([...event.actor_names, ...event.target_names, ...event.faction_names, ...(event.location_name ? [event.location_name] : [])]
		.some(name => !named(passage, nameOf(name)))) return false;
	const marker = eventVerbs[event.type];
	if (marker && (!marker.test(passage) || (event.status === 'committed' && !completedAction(prose, passage)))) return false;
	if (event.type === 'marriage' && (/\b(?:plan(?:s|ned)?|vows?|proposes?|promises?|engaged|betrothed|intend(?:s|ed)?|to be)\b/i.test(sentence)
		|| new Set([...event.actor_names, ...event.target_names]).size < 2)) return false;
	if (!named(passage, event.title)) event.title = passage.slice(0, 120);
	event.memory_impact = {};
	event.reason = null;
	return true;
}

/** An item in a room must be the subject of the placement or the direct
 * object of placing it. Standing near an object does not create a record. */
function placed(item: WorldStateUpdate['items'][number], prose: string) {
	if (!item.location || /\b(?:inventory|carried|equipped)\b/i.test(item.location)) return false;
	const quote = supportingSentence(prose, undefined, sentence => {
		if (!completedAction(prose, sentence)) return false;
		const resting = /\b(?:stands?|lies?|rests?|sits?|hangs?)\s+(?:on|at|under|in|inside|beside|by|above)\b/i.exec(sentence);
		if (resting) return identityKey(sentence.slice(0, resting.index)).endsWith(identityKey(item.name))
			&& named(sentence.slice(resting.index + resting[0].length), item.location!);
		const moving = /\b(?:places?|placed|sets?|leaves?|left|drops?|dropped|puts?)\s+(.+?)\s+(?:on|at|under|in|inside|beside|by|above)\s+(.+)/i.exec(sentence);
		return !!moving && named(moving[1], item.name) && named(moving[2], item.location!);
	});
	if (!quote) return false;
	if (item.description && !named(quote, item.description)) item.description = null;
	delete item.equipped;
	delete item.quantity;
	return true;
}

type Lore = WorldStateUpdate['lorebook_entries'][number];
const enlist = /\b(?:joins?|joined|sworn|enlists?|enlisted|inducted|admitted|serves?|served|member)\b/i;
const resign = /\b(?:leaves?|left|resigns?|resigned|dismissed|expelled|deserts?|deserted|removed)\b/i;
function verifiedLore(entry: Lore, prose: string) {
	if (['item', 'character', 'location'].includes(entry.type)) return false;
	entry.state_overrides = {};
	entry.aliases = [];
	entry.hidden_info = null;
	entry.keywords = entry.keywords.filter(word => named(prose, word));
	const supports = (value: string, marker?: RegExp, subject = entry.name) => !!supportingSentence(prose, undefined,
		sentence => !!completedAction(prose, sentence) && named(sentence, entry.name) && named(sentence, value)
			&& (!marker || marker.test(predicate(sentence, subject))));
	if (entry.description && !supports(entry.description)) entry.description = '';
	if (entry.type !== 'faction') return !!entry.description;
	entry.known_members = entry.known_members.filter(name => supports(name, enlist, name));
	entry.members_left = entry.members_left.filter(name => supports(name, resign, name));
	entry.territory = entry.territory.filter(place => supports(place, /\b(?:takes?|took|captures?|captured|annexe[sd]|claims?|holds?|controls?)\b/));
	entry.territory_lost = entry.territory_lost.filter(place => supports(place, /\b(?:loses?|lost|abandons?|abandoned|cedes?|ceded|surrenders?|surrendered)\b/));
	entry.faction_goals = entry.faction_goals.filter(goal => supports(goal.description, agency.currentGoal));
	entry.faction_projects = entry.faction_projects.filter(project => {
		if (!supports(project.project, /\b(?:begins?|began|starts?|started|completes?|completed|builds?|develops?|launches?|plans?|blocks?|closes?)\b/)) return false;
		if (project.progress && !supports(String(project.progress))) return false;
		project.costs = {};
		project.gains = {};
		project.risks = [];
		project.due_turn = null;
		project.world_time = null;
		return true;
	});
	const strength = entry.faction_strength;
	if (strength) {
		for (const key of ['soldiers', 'ships', 'gold'] as const) {
			const amount = strength[key];
			if (amount == null || !(supports(amount + ' ' + key, /\b(?:commands?|fields?|has|controls?|holds?|owns?|musters?|totals?)\b/)
				|| supports(key + ' ' + amount))) delete strength[key];
		}
		if (!strength.gold_unit || !strength.gold || !supports(strength.gold_unit)) delete strength.gold_unit;
		if (!strength.influence || !supports(strength.influence)) delete strength.influence;
		if (!Object.keys(strength).length) entry.faction_strength = null;
	}
	if (entry.faction_disposition && !supports(entry.faction_disposition)) entry.faction_disposition = null;
	return !!(entry.known_members.length || entry.members_left.length || entry.territory.length || entry.territory_lost.length
		|| entry.faction_goals.length || entry.faction_projects.length || entry.faction_strength || entry.faction_disposition);
}

export function filterOtherChanges(update: WorldStateUpdate, prose: string, players: string[]) {
	update.items = update.items.filter(item => placed(item, prose));
	update.lorebook_entries = update.lorebook_entries.filter(entry => verifiedLore(entry, prose));
	update.story_beats = update.story_beats.filter(beat => {
		const text = beat.description || beat.title;
		return !!directEvidence(prose, text) && named(text, beat.title);
	});
	if (update.campaign_state) {
		update.campaign_state = update.campaign_state.filter(change => {
			const sentence = directEvidence(prose, change.evidence);
			return !!sentence && proposition(sentence) === proposition(change.statement) && named(change.evidence, change.statement);
		});
		if (!update.campaign_state.length) delete update.campaign_state;
	}
	if (update.faction_standing) {
		update.faction_standing = update.faction_standing.filter(row => {
			const verb = predicate(row.quote, row.faction);
			const marker = row.delta > 0 ? /\b(?:welcomes?|trusts?|rewards?|ally|allied|allows?|honors?|friendly)\b/
				: /\b(?:hostile|distrusts?|rejects?|bars?|condemns?|expels?|enemy|bans?)\b/;
			if (!completedAction(prose, row.quote) || !marker.test(verb) || !players.some(name => named(verb, name))) return false;
			row.reason = row.quote.slice(0, 300);
			return true;
		});
		if (!update.faction_standing.length) delete update.faction_standing;
	}
	if (update.threads) {
		update.threads = update.threads.filter(row => !!row.quote && !!directEvidence(prose, row.quote)
			&& named(row.quote, row.thread) && (!row.state || named(row.quote, row.state)));
		if (!update.threads.length) delete update.threads;
	}
	for (const key of ['mood', 'player_ledger', 'player_reputation', 'time_delta'] as const) {
		const value = update[key];
		if (!value) continue;
		const quoted = supportingSentence(prose, undefined, sentence => !!completedAction(prose, sentence) && named(sentence, value)
			&& (key !== 'time_delta' || /\b(?:pass(?:es|ed)?|elapsed|later|after|for)\b/i.test(sentence))
			&& (key !== 'player_reputation' || (players.some(name => named(sentence, name)) && /\b(?:known|reputation|called|hailed|renowned)\b/i.test(sentence))));
		if (!quoted) delete update[key];
	}
}
