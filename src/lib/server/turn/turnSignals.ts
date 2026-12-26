import type { TurnRequest } from '$lib/contracts/memory';
import { isNarrativeControlInput } from '$lib/services/ai/context/controlInput';
import { parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { sliceWellFormedText, toWellFormedText } from './wellFormedText';
import type { DeterministicGmToolPlanInput } from './gmExploration';

export const ROUTINE_STATUS_PATTERN = /\b(?:status|progress|how (?:far|much|long)|what has (?:happened|changed)|is (?:it|the work) (?:done|moving|underway))\b/i;
export const WIKI_PREFETCH_PATTERN = /\b(?:lore|history|legend|customs?|traditions?|what do i know|what would i know|who (?:is|was|were)|where (?:is|was|were)|research|remember|recall)\b/i;
export const KNOWLEDGE_ACTION_PATTERN = /\b(?:ask\s+.+\s+about|discover|examine|identify|inspect|investigate|read|recognize|study|translate|what (?:does|is|are)|why (?:does|is|are)|how (?:does|is|are)|meaning|origin)\b/i;
export const SOCIAL_STAKES_PATTERN = /\b(?:accuse|apologize|bargain|betray|blackmail|bribe|comfort|compliment|confess|convince|deceive|demand|embrace|flirt|insult|intimidate|kiss|lie to|negotiate|offer (?:an? )?(?:alliance|deal|marriage|truce)|persuade|plead|propose|reassure|request (?:aid|help|support)|secret alliance|swear|threaten|trust)\b/i;
export const ACTOR_DEPTH_PATTERN = /\b(?:ask\s+.+\s+about|confront|follow|interrogate|investigate|observe|question|suspect|what .+ (?:believes?|knows?|wants?)|motives?)\b/i;
export const ACTOR_CALL_PATTERN = /\b(?:call for|summon|greet|speak to|speak with|talk to|talk with|address)\b/i;
export const SCENE_CHECK_PATTERN = /\b(?:ambush|attack|break into|chase|climb|cross|escape|fly|infiltrate|journey|reach|ride|sail|set out|sneak|teleport|travel)\b/i;
export const MEMORY_LOOKBACK_PATTERN = /\b(?:again|before|debt|earlier|heard about|last time|oath|previous(?:ly)?|promised?|recall|remember|told me|what happened|when did|who (?:said|told))\b/i;
export const STORY_OPENING_LOOKBACK_PATTERN = /\b(?:at (?:the|our|my) (?:start|beginning) of (?:the|our|my) (?:story|journey|campaign)|(?:first|opening) (?:scene|turns?|entries))\b/i;

export function isOutOfCharacterTurn(request: Pick<TurnRequest, 'playerText' | 'actionType'>): boolean {
	return request.actionType === 'ooc' || isNarrativeControlInput(request.playerText);
}

/**
 * The composer's Story selection: the player writes as the story's author, so what they wrote
 * happens. It is not an attempt to adjudicate: no action check, scene floor or actor decision runs.
 */
export function isStoryDirectionTurn(request: Pick<TurnRequest, 'playerText' | 'actionType'>): boolean {
	return request.actionType === 'story' && !isOutOfCharacterTurn(request) && !parseParallelPovCommand(request.playerText);
}

export function normalizedReference(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function textReferencesName(text: string, name: string): boolean {
	const needle = normalizedReference(name);
	if (needle.length < 3) return false;
	return ` ${normalizedReference(text)} `.includes(` ${needle} `);
}

export function entityAliases(entity: DeterministicGmToolPlanInput['entities'][number]): string[] {
	if (!entity.state || typeof entity.state !== 'object' || Array.isArray(entity.state)) return [];
	const aliases = (entity.state as Record<string, unknown>).aliases;
	return Array.isArray(aliases)
		? aliases.filter((alias): alias is string => typeof alias === 'string' && alias.trim().length > 0)
		: [];
}

export function uniqueStrings(values: Array<string | null | undefined>): string[] {
	return [...new Set(values.map((value) => value?.trim() ?? '').filter(Boolean))];
}

export function compactRouterText(value: string, maxChars: number): string {
	const clean = toWellFormedText(value).replace(/\s+/g, ' ').trim();
	return clean.length <= maxChars ? clean : `${sliceWellFormedText(clean, Math.max(0, maxChars - 3)).trimEnd()}...`;
}
