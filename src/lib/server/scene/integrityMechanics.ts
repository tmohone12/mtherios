import { characterResourceKey, isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import type { WorldStateUpdate } from '$lib/services/ai/tools/schemas';
import { asRecord } from '../values';
import { completedAction, identityKey, named, sourceSentence, supportingSentence } from './integrityEvidence';

type Actor = { name: string; state?: unknown; metadata?: unknown };
type Effect = Record<string, unknown>;
const numberWords = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const amount = (raw: string) => numberWords.includes(raw) ? numberWords.indexOf(raw) : Number(raw);
const debit = /^(?:loses?|lost|takes?|took|suffers?|suffered|spends?|spent|uses?|used|pays?|paid|drops?|falls?|fell|decreases?|decreased|reduced)\b/;
const credit = /^(?:gains?|gained|regains?|regained|recovers?|recovered|restores?|restored|heals?|healed|earns?|earned|rises?|rose|increases?|increased|adds?|added)\b/;
const cost = /^(?:\w+)(?: by)? (\w+) (?:points? of )?(.*)$/;
const firstClause = (words: string) => words.split(/\b(?:and|but|while|whereas|then|before|after|as|in order to|to inspect|to examine|to see)\b/i, 1)[0].trim();

function begins(phrase: string, label: string) {
	return label.length > 0 && (phrase + ' ').startsWith(label + ' ');
}
function names(actor: Actor) {
	const aliases = asRecord(actor.state).aliases;
	const labels = Array.isArray(aliases) ? aliases.filter((name): name is string => typeof name === 'string') : [];
	return [actor.name, ...labels, ...(isPlayerCharacterRecord(actor) ? ['you', 'your'] : [])].map(identityKey).filter(Boolean);
}
function acted(quote: string, actor: Actor) {
	const words = identityKey(quote).replace(/^(?:then|next|immediately|a moment later|moments later) /, '');
	for (const name of names(actor)) {
		for (const label of [name, name + "'s"]) if (begins(words, label)) return words.slice(label.length).trim();
	}
	return '';
}

/** Tie the signed amount to its resource in the same clause. Finding a number
 * elsewhere in a description, roll or second character's injury is insufficient. */
export function statedResource(words: string, effect: Effect) {
	const resource = String(effect.resource ?? '');
	const hp = characterResourceKey(resource) === 'hp';
	const labels = hp ? ['hp', 'hit points', 'hit point', 'health'] : [identityKey(resource)];
	const first = labels.find(label => begins(words, label));
	const operation = first ? words.slice(first.length).trim().replace(/^(?:is |was |has )/, '') : words;
	if (effect.op === 'resource_set') {
		if (!first) return false;
		const stated = operation.replace(/^(?:now |set to |at |restored to |refilled to )/, '');
		if (effect.toMax && !/^(?:full|max(?:imum)?)\b/.test(stated)) return false;
		if (effect.value != null && amount(stated.split(' ')[0]) !== effect.value) return false;
		return effect.max == null || named(stated, 'maximum ' + effect.max) || begins(stated, String(effect.value) + ' ' + effect.max);
	}
	const delta = Number(effect.delta);
	if (!delta || !(delta < 0 ? debit : credit).test(operation)) return false;
	const match = cost.exec(operation + ' ');
	if (!match || amount(match[1]) !== Math.abs(delta)) return false;
	if (first) return true;
	const tail = match[2].trim();
	return labels.some(label => begins(tail, label)) || (hp && delta < 0 && begins(tail, 'damage'));
}

export function meterEvidence(prose: string, meter: WorldStateUpdate['meter_changes'][number]) {
	const quote = supportingSentence(prose, undefined, sentence => {
		if (!completedAction(prose, sentence)) return false;
		const words = identityKey(sentence);
		if (meter.initial != null && !named(words, 'from ' + meter.initial)) return false;
		if (meter.max != null && !named(words, 'maximum ' + meter.max) && !named(words, 'max ' + meter.max)) return false;
		return statedResource(words, { op: 'meter_change', delta: meter.delta, resource: meter.name });
	});
	if (!quote) return false;
	meter.reason = quote;
	delete meter.visible;
	return true;
}

/** Applied after ID resolution, so the spelling in a proposal cannot authorize
 * a consequence for a different patient, owner or recipient. */
export function supportsActorEffect(prose: string, actor: Actor, effect: Effect) {
	const quote = String(asRecord(effect.source).quote ?? '');
	const sentence = sourceSentence(prose, quote);
	if (!sentence) return false;
	const words = identityKey(quote);
	const labels = names(actor);
	if (effect.op === 'resource_delta' && characterResourceKey(String(effect.resource)) === 'hp') {
		const hit = /\b(?:hits?|strikes?|struck|cuts?|bit|bites?|claws?|clubs?|clubbed|slashes|stabs?|pierces?|crushes|bruises|bruised)\s+(.+?)\s+for\s+(\w+)\s+(?:points of )?(?:damage|hp|hit points?)\b/.exec(words);
		if (hit) return -amount(hit[2]) === effect.delta && labels.some(name => begins(firstClause(hit[1]), name));
	}
	if (effect.op === 'item_acquire' && /\b(?:gives?|gave|hands?|handed|passes?|passed)\b/.test(words)) {
		return supportsRecipient(actor, effect) && named(firstClause(words), String(effect.item ?? ''));
	}
	if (effect.op === 'condition_remove' && /\bpoison (?:leaves|left|fades from)\b/.test(words)) {
		return labels.some(label => named(words, label + "'s blood") || (label === 'your' && named(words, 'your blood')));
	}
	const action = acted(quote, actor);
	if (!action || !acted(sentence, actor)) return false;
	if (effect.op === 'resource_delta' || effect.op === 'resource_set') {
		return action.split(' and ').some(clause => statedResource(clause, effect));
	}
	if (String(effect.op).startsWith('condition_')) {
		if (effect.op === 'condition_add' && !/\b(?:becomes?|became|suffers?|suffered|sustains?|sustained|gets?|got|is|was|breaks?|broke|snaps?|snapped|bleeds?|starts?|falls?|fell|contracts?|contracted|gains?|gained)\b/.test(action)) return false;
		if (effect.op === 'condition_update' && !/\b(?:worsens?|worsened|eases?|eased|improves?|improved|becomes?|became|grows?|grew|now)\b/.test(action)) return false;
		return true; // The stored condition is identified and checked by applyCondition.
	}
	if (!named(firstClause(action), String(effect.item ?? ''))) return false;
	if (Number(effect.quantity) > 1 && !named(action, String(effect.quantity)) && !named(action, numberWords[Number(effect.quantity)] ?? '')) return false;
	switch (effect.op) {
		case 'item_acquire': return /^(?:takes?|took|accepts?|accepted|receives?|received|gets?|got|obtains?|obtained|gains?|gained|buys?|bought|picks? up|picked up|acquires?|acquired|pockets?|pocketed|collects?|collected|is given|was given|wins?|won)\b/.test(action);
		case 'item_transfer': return /^(?:gives?|gave|hands?|handed|passes?|passed|returns?|returned|transfers?|transferred|sends?|sent|trades?|traded|tosses|tossed)\b/.test(action);
		case 'item_consume': return /^(?:uses?|used|consumes?|consumed|drinks?|drank|eats?|ate|loses?|lost|spends?|spent|fires?|fired|breaks?|broke|destroys?|destroyed|drops?|dropped|discards?|discarded|burns?|burned|throws?|threw|swallows?|swallowed)\b/.test(action);
		case 'item_equip': return /^(?:equips?|equipped|puts? on|dons?|donned|draws?|drew|wields?|wielded)\b/.test(action);
		case 'item_unequip': return /^(?:unequips?|unequipped|takes? off|took off|doffs?|doffed|sheathes?|sheathed|removes?|removed|stows?|stowed|unbuckles?|unbuckled)\b/.test(action);
		default: return false;
	}
}

export function supportsRecipient(actor: Actor, effect: Effect) {
	const words = firstClause(identityKey(String(asRecord(effect.source).quote ?? '')));
	const recipient = words.split(/\b(?:gives?|gave|hands?|handed|passes?|passed|returns?|returned|transfers?|transferred|sends?|sent|trades?|traded|tosses|tossed)\b/)[1]?.trim();
	return !!recipient && names(actor).some(name => begins(recipient, name) || named(recipient, 'to ' + name));
}

export function supportsCondition(quote: string, condition: string) {
	const specific = identityKey(condition).replace(/^(?:injured|damaged|wounded|broken|fractured|bruised|severe|mild|minor|moderate) /, '').replace(/^poisoned$/, 'poison');
	const action = firstClause(quote.replace(/\band (?:her|his|their|your) /i, ' '));
	return named(action, condition) || named(action, specific);
}
