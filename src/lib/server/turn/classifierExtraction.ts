import { EXTRACTION_SHAPE_INSTRUCTION, repairExtractionAliases } from './extractionShape';
import { checkSceneEnvelope, sceneResponseSchema } from '../scene/contract';
import type { ClassifierPrior } from '../scene/classifier';
import { buildStateExtractionPrompt } from './promptPacket';
import { renderNarratorChangesForExtraction } from './narratorChanges';
import { campaignStateExtractionContext } from '$lib/contracts/campaignState';
import { z } from 'zod';
import { dueEventFeedbackSchema, type DueEventCandidate } from '$lib/server/events/dueEventFeedback';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { removeMisplacedMechanics } from '$lib/contracts/gameplayEffects';
import { ACTOR_KNOWLEDGE_EXTRACTION_INSTRUCTION, GAMEPLAY_EFFECT_EXTRACTION_INSTRUCTION, buildCharacterCreationInstructions, buildClassifierLocationContext, buildGameplayStatePacket, stateExtractionNarration, type GameplayItemRecord, type LocationIdentityRecord } from './promptPacket';
import { buildClassifierCharacterContext, buildClassifierAgreementContext, type AgreementContextRecord } from './promptPacket';
import type { CharacterContextRecord } from '$lib/utils/characterState';
import { NPC_AGENCY_EXTRACTION_INSTRUCTION } from '$lib/contracts/npcAgency';
import { parseJsonFromGeneratedText, type ResponseSchemaOptions, type ServerGenerationResult } from './provider';
import { turnUpdateOperationCount } from './patchValidator';
import { toWellFormedText } from './wellFormedText';
import { type ResolvedGenerationService, asRecord } from './turnValues';


function stripJsonSchemaMeta(schema: Record<string, unknown>): Record<string, unknown> {
	const { $schema: _schema, ...rest } = schema;
	return rest;
}

/**
 * The update schema the Classifier is shown. A character's `developments` are the GameMaster's to write
 * (gmLed.ts): a helper model that is shown a list field fills it on every turn, as it did with traits.
 */
function classifierUpdateSchema(): Record<string, unknown> {
	const schema = stripJsonSchemaMeta(z.toJSONSchema(worldStateUpdateSchema) as Record<string, unknown>);
	const characters = (schema.properties as Record<string, { items?: { properties?: Record<string, unknown>; required?: string[] } }> | undefined)?.characters?.items;
	for (const key of ['developments', 'evidence']) {
		if (characters?.properties) delete characters.properties[key];
		if (characters?.required) characters.required = characters.required.filter(name => name !== key);
	}
	// Who left a faction and what it lost are the GameMaster's to write as well (gmLed.ts `factions`).
	const lore = (schema.properties as Record<string, { items?: { properties?: Record<string, unknown>; required?: string[] } }> | undefined)?.lorebook_entries?.items;
	for (const key of ['members_left', 'territory_lost']) {
		if (lore?.properties) delete lore.properties[key];
		if (lore?.required) lore.required = lore.required.filter(name => name !== key);
	}
	// So are the story's threads: a helper shown the list would open one for every scene.
	delete (schema.properties as Record<string, unknown> | undefined)?.threads;
	if (Array.isArray(schema.required)) schema.required = schema.required.filter(key => key !== 'threads');
	return schema;
}

export function buildStateExtractionResponseSchema(scene = false): ResponseSchemaOptions {
	if (scene) return { name: 'mtherios_state_patch', strict: true, schema: sceneResponseSchema() };
	return {
		name: 'mtherios_state_patch',
		strict: true,
		schema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				update: classifierUpdateSchema(),
				dueEventFeedback: stripJsonSchemaMeta(z.toJSONSchema(z.array(dueEventFeedbackSchema).max(16)) as Record<string, unknown>),
			},
			required: ['update', 'dueEventFeedback'],
		},
	};
}

const strictWorldStateUpdateSchema = worldStateUpdateSchema.strict();
const strictExtractedUpdateSchema = z.object({ update: strictWorldStateUpdateSchema, dueEventFeedback: z.array(dueEventFeedbackSchema).max(16).optional() }).strict();

export const DEFAULT_STATE_EXTRACTION_SYSTEM = 'You extract canonical state changes for a text adventure. Return strict JSON only.';

export function classifierGenerationMaxTokens(
	generation: Pick<ResolvedGenerationService['generation'], 'maxTokens'>,
	fallback = 2048,
): number {
	return generation.maxTokens ?? fallback;
}

export function classifierRepairGeneration(
	generation: { maxTokens?: number; reasoningEffort?: string | null },
	result: Pick<ServerGenerationResult, 'finishReason'>,
) {
	const maxTokens = classifierGenerationMaxTokens(generation);
	const exhausted = ['length', 'max_tokens'].includes(result.finishReason ?? '');
	return {
		maxTokens: exhausted ? Math.max(maxTokens, Math.min(16384, maxTokens * 2)) : maxTokens,
		reasoningEffort: exhausted ? 'low' : generation.reasoningEffort ?? 'off',
	};
}

export function classifierRepairRequest(
	system: string, generation: Parameters<typeof classifierRepairGeneration>[0],
	answer: ServerGenerationResult, error: unknown, context: Omit<Parameters<typeof buildStateExtractionRepairPrompt>[0], 'attemptedOutput' | 'validationError'>,
) {
	return {
		...classifierRepairGeneration(generation, answer), temperature: 0, maxRetries: 0,
		system: `${system}\nRepair invalid extraction JSON. Return strict JSON only.`,
		prompt: buildStateExtractionRepairPrompt({ ...context, attemptedOutput: answer.text,
			validationError: error instanceof Error ? error.message : String(error) }),
	};
}

function normalizeExtractedCharacter(value: Record<string, unknown>): Record<string, unknown> {
	const character = { ...value };
	if (typeof character.status === 'string') {
		const status = character.status.trim().toLowerCase();
		const normalizedStatus = ({ dead: 'deceased', gone: 'departed', archived: 'inactive' } as Record<string, string>)[status] ?? status;
		if (['active', 'departed', 'deceased', 'inactive'].includes(normalizedStatus)) character.status = normalizedStatus;
	}
	for (const key of ['aliases', 'traits', 'pressures', 'faction_tags', 'goals']) {
		if (typeof character[key] === 'string' && character[key].trim()) character[key] = [character[key].trim()];
	}
	if (character.relationship && typeof character.relationship === 'object' && !Array.isArray(character.relationship)) {
		const status = (character.relationship as Record<string, unknown>).status;
		if (typeof status === 'string' && status.trim()) character.relationship = status.trim();
	}
	if (character.eventMemory && typeof character.eventMemory === 'object' && !Array.isArray(character.eventMemory)) {
		const memory = { ...(character.eventMemory as Record<string, unknown>) };
		for (const key of ['did', 'saw', 'knew', 'knows']) {
			if (typeof memory[key] === 'string' && memory[key].trim()) memory[key] = [memory[key].trim()];
		}
		character.eventMemory = memory;
	}
	return character;
}

function normalizeExtractedRelationship(value: Record<string, unknown>): Record<string, unknown> {
	const relationship = { ...value };
	if (typeof relationship.sourceName !== 'string' && typeof relationship.from === 'string') relationship.sourceName = relationship.from;
	if (typeof relationship.targetName !== 'string' && typeof relationship.to === 'string') relationship.targetName = relationship.to;
	const allowedTypes = new Set([
		'member-of', 'leader-of', 'allied-with', 'enemy-of', 'located-in', 'part-of',
		'created-by', 'triggered-by', 'knows-about', 'owns', 'serves', 'related-to',
	]);
	if (typeof relationship.type === 'string' && !allowedTypes.has(relationship.type)) {
		if (typeof relationship.label !== 'string') relationship.label = relationship.type;
		relationship.type = 'related-to';
	}
	return relationship;
}

function normalizeSingletonCollection(value: unknown, nameKey: string, normalize?: (record: Record<string, unknown>) => Record<string, unknown>): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => item && typeof item === 'object' && !Array.isArray(item) && normalize
			? normalize(item as Record<string, unknown>)
			: item);
	}
	if (!value || typeof value !== 'object') return value;
	const record = value as Record<string, unknown>;
	if (Object.keys(record).length === 0) return [];
	const normalizedDirect = normalize ? normalize(record) : record;
	if (typeof normalizedDirect[nameKey] === 'string') return [normalizedDirect];
	const entries = Object.entries(record);
	if (!entries.every(([, item]) => item && typeof item === 'object' && !Array.isArray(item))) return value;
	return entries.map(([name, item]) => {
		const normalized = { [nameKey]: name, ...(item as Record<string, unknown>) };
		return normalize ? normalize(normalized) : normalized;
	});
}

function normalizeStateExtractionShape(raw: unknown): unknown {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
	const root = raw as Record<string, unknown>;
	const wrapped = Object.prototype.hasOwnProperty.call(root, 'update');
	let updateValue = wrapped ? root.update : root;
	if (updateValue && typeof updateValue === 'object' && !Array.isArray(updateValue)) {
		const nested = updateValue as Record<string, unknown>;
		if (Object.keys(nested).length === 1 && nested.update && typeof nested.update === 'object' && !Array.isArray(nested.update)) {
			updateValue = nested.update;
		}
	}
	if (!updateValue || typeof updateValue !== 'object' || Array.isArray(updateValue)) return raw;
	const update = updateValue as Record<string, unknown>;
	const normalizedCollections: Record<string, unknown> = { ...update };
	for (const [singular, plural] of [
		['character', 'characters'], ['location', 'locations'], ['item', 'items'],
		['conversation', 'conversations'], ['relationship', 'relationships'],
		['story_beat', 'story_beats'], ['timeline_event', 'timeline_events'],
		['meter_change', 'meter_changes'], ['agreement', 'agreements'],
		['lorebook_entry', 'lorebook_entries'],
	] as const) {
		if (update[singular] === undefined || update[plural] !== undefined) continue;
		normalizedCollections[plural] = normalizeSingletonCollection(update[singular], singular === 'relationship' ? 'sourceName' : singular === 'conversation' ? 'npcName' : singular === 'story_beat' || singular === 'timeline_event' ? 'title' : singular === 'agreement' ? 'action' : 'name');
		delete normalizedCollections[singular];
	}
	for (const [key, nameKey] of [
		['locations', 'name'], ['items', 'name'], ['conversations', 'npcName'],
		['story_beats', 'title'], ['timeline_events', 'title'], ['meter_changes', 'name'],
		['agreements', 'action'], ['lorebook_entries', 'name'],
	] as const) {
		if (normalizedCollections[key] !== undefined) normalizedCollections[key] = normalizeSingletonCollection(normalizedCollections[key], nameKey);
	}
	if (normalizedCollections.relationships !== undefined) normalizedCollections.relationships = normalizeSingletonCollection(normalizedCollections.relationships, 'sourceName', normalizeExtractedRelationship);
	const normalizedCharacterValue = normalizedCollections.characters;
	if (!normalizedCharacterValue) return wrapped ? { ...root, update: normalizedCollections } : normalizedCollections;
	if (Array.isArray(normalizedCharacterValue)) {
		const normalizedUpdate = {
			...normalizedCollections,
			characters: normalizedCharacterValue.map((character) => character && typeof character === 'object' && !Array.isArray(character)
				? normalizeExtractedCharacter(character as Record<string, unknown>)
				: character),
		};
		return wrapped ? { ...root, update: normalizedUpdate } : normalizedUpdate;
	}
	if (typeof normalizedCharacterValue !== 'object') return raw;

	const characterRecord = normalizedCharacterValue as Record<string, unknown>;
	let normalizedCharacters: unknown[] | null = null;
	if (Object.keys(characterRecord).length === 0) {
		normalizedCharacters = [];
	} else if (typeof characterRecord.name === 'string' && characterRecord.name.trim()) {
		normalizedCharacters = [normalizeExtractedCharacter(characterRecord)];
	} else {
		const entries = Object.entries(characterRecord);
		if (entries.every(([name, value]) => /[a-z]/i.test(name)
			&& value !== null
			&& typeof value === 'object'
			&& !Array.isArray(value))) {
			normalizedCharacters = entries.map(([name, value]) => normalizeExtractedCharacter({
				name,
				...(value as Record<string, unknown>),
			}));
		}
	}
	if (!normalizedCharacters) return raw;

	const normalizedUpdate = { ...normalizedCollections, characters: normalizedCharacters };
	return wrapped ? { ...root, update: normalizedUpdate } : normalizedUpdate;
}

export interface ParsedStateExtraction {
	update: z.infer<typeof worldStateUpdateSchema>;
	dueEventFeedback: z.infer<typeof dueEventFeedbackSchema>[];
	warnings: string[];
	operationCount: number;
	/** Field names and options corrected before validation (extractionShape.ts). For the call log, not the player. */
	shapeFixes?: string[];
}

export function parseStateExtractionResult(text: string, scene?: { dueEventCandidates: DueEventCandidate[]; narration: string }): ParsedStateExtraction {
	if (scene) {
		const raw = parseJsonFromGeneratedText(text);
		checkSceneEnvelope(raw, scene.dueEventCandidates, scene.narration);
		return validateStateExtraction(raw);
	}
	const shapeFixes: string[] = [];
	const raw = normalizedStateExtraction(text, shapeFixes);
	// Nested objects strip unknown keys silently; a misplaced HP or condition change is reported instead.
	const misplaced = removeMisplacedMechanics(extractionUpdateRecord(raw));
	const tolerated = tolerateMinorExtractionFaults(raw);
	const parsed = validateStateExtraction(raw);
	const warnings = [...misplaced, ...tolerated];
	return {
		...parsed,
		...(warnings.length ? { warnings: [...warnings, ...parsed.warnings] } : {}),
		...(shapeFixes.length ? { shapeFixes } : {}),
	};
}

/** The classifier answer with its known shape variants normalized, before validation. */
export function normalizeStateExtractionText(text: string): unknown {
	return normalizedStateExtraction(text);
}

function extractionUpdateRecord(raw: unknown): unknown {
	const root = asRecord(raw);
	return Object.prototype.hasOwnProperty.call(root, 'update') ? root.update : root;
}

function normalizedStateExtraction(text: string, shapeFixes?: string[]): unknown {
	if (!text.trim()) throw new Error('Classifier returned an empty state extraction response.');
	let raw = normalizeStateExtractionShape(parseJsonFromGeneratedText(text));
	// Right content under the wrong field name or option (extractionShape.ts); corrected before anything is validated.
	const aliasFixes = repairExtractionAliases(raw);
	if (shapeFixes) shapeFixes.push(...aliasFixes);
	const root = asRecord(raw);
	let feedbackItems = root.dueEventFeedback;
	if (feedbackItems && typeof feedbackItems === 'object' && !Array.isArray(feedbackItems)) {
		const feedback = feedbackItems as Record<string, unknown>;
		const entries = Object.entries(feedback);
		if (entries.length === 0) feedbackItems = [];
		else if (typeof feedback.id === 'string' || typeof feedback.eventId === 'string') feedbackItems = [feedback];
		else if (entries.length <= 16 && entries.every(([id, value]) => /^(?:event_|plot_event_|faction_cue_)/.test(id)
			&& value !== null && typeof value === 'object' && !Array.isArray(value)
			&& ((value as Record<string, unknown>).id == null || (value as Record<string, unknown>).id === id))) {
			feedbackItems = entries.map(([id, value]) => ({ id, ...(value as Record<string, unknown>) }));
		} else if (entries.every(([key]) => ['status', 'outcome', 'evidenceSpan'].includes(key))
			&& ['deferred', 'uncertain'].includes(String(feedback.outcome ?? feedback.status))) feedbackItems = [];
		if (feedbackItems !== root.dueEventFeedback) raw = { ...root, dueEventFeedback: feedbackItems };
	}
	// A known character given by entityId alone validates with an empty name; apply fills in its canonical name.
	const characters = asRecord(extractionUpdateRecord(raw)).characters;
	for (const item of Array.isArray(characters) ? characters : []) {
		const character = asRecord(item);
		if (character.name == null && typeof character.entityId === 'string' && character.entityId.trim()) character.name = '';
	}
	for (const item of Array.isArray(feedbackItems) ? feedbackItems : []) {
		const feedback = asRecord(item);
		if (feedback.id == null && typeof feedback.eventId === 'string') {
			feedback.id = feedback.eventId;
			delete feedback.eventId;
		}
		if (feedback.outcome == null && ['realized', 'signal', 'deferred', 'uncertain'].includes(String(feedback.status))) {
			feedback.outcome = feedback.status;
			delete feedback.status;
		}
		if ((feedback.outcome === 'deferred' || feedback.outcome === 'uncertain') && feedback.evidenceSpan == null)
			feedback.evidenceSpan = '';
	}
	return raw;
}

/**
 * Fixes, in place, the two slips that used to cost a whole second Classifier call (about 5% of extractions,
 * 2026-11): a gameplay effect missing a required part (an item_transfer with no receiver, a condition change
 * with no condition) is dropped, since an incomplete mechanic cannot be applied and nothing else depends on it;
 * and a list longer than its limit is cut to the limit. Anything else is left for repair.
 */
function tolerateMinorExtractionFaults(raw: unknown): string[] {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
	const root = raw as Record<string, unknown>;
	const wrapped = Object.prototype.hasOwnProperty.call(root, 'update');
	const schema = wrapped ? strictExtractedUpdateSchema : strictWorldStateUpdateSchema;
	const effectsAt = wrapped ? 1 : 0;
	const warnings: string[] = [];
	for (let round = 0; round < 3; round += 1) {
		const result = schema.safeParse(raw);
		if (result.success) break;
		const dropEffects = new Set<number>();
		let changed = false;
		for (const issue of result.error.issues) {
			const path = issue.path;
			if (path[effectsAt] === 'effects' && typeof path[effectsAt + 1] === 'number' && (!wrapped || path[0] === 'update')) {
				dropEffects.add(path[effectsAt + 1] as number);
				continue;
			}
			const maximum = (issue as { maximum?: unknown }).maximum;
			const list = valueAtPath(raw, path);
			if (issue.code === 'too_big' && Array.isArray(list) && typeof maximum === 'number' && list.length > maximum) {
				list.length = maximum;
				warnings.push(`Trimmed ${path.join('.')} to ${maximum} items.`);
				changed = true;
			}
		}
		const effects = valueAtPath(raw, wrapped ? ['update', 'effects'] : ['effects']);
		if (dropEffects.size && Array.isArray(effects)) {
			for (const index of [...dropEffects].sort((left, right) => right - left)) effects.splice(index, 1);
			warnings.push(`Dropped ${dropEffects.size} incomplete gameplay effect${dropEffects.size === 1 ? '' : 's'}.`);
			changed = true;
		}
		if (!changed) break;
	}
	return warnings;
}

function validateStateExtraction(raw: unknown): ParsedStateExtraction {
	const wrapped = strictExtractedUpdateSchema.safeParse(raw);
	if (wrapped.success) {
		return {
			update: wrapped.data.update,
			dueEventFeedback: wrapped.data.dueEventFeedback ?? [],
			warnings: [],
			operationCount: turnUpdateOperationCount(wrapped.data.update),
		};
	}
	const direct = strictWorldStateUpdateSchema.safeParse(raw);
	if (!direct.success) {
		const issues = [...wrapped.error.issues, ...direct.error.issues]
			.slice(0, 4)
			.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
			.join('; ');
		throw new Error(`Classifier returned an invalid state extraction response: ${issues}`);
	}
	return { update: direct.data, dueEventFeedback: [], warnings: [], operationCount: turnUpdateOperationCount(direct.data) };
}

/**
 * Parse a repaired extraction. If it is still invalid, keep the valid parts of it (or of the first
 * answer): malformed list items and unknown keys are dropped and the rest is validated again.
 */
export function parseRepairedStateExtraction(repairedText: string, initialText?: string | null): ParsedStateExtraction {
	try {
		return parseStateExtractionResult(repairedText);
	} catch (error) {
		for (const text of [repairedText, initialText]) {
			const salvaged = text ? salvageStateExtractionResult(text) : null;
			if (salvaged) return salvaged;
		}
		throw error;
	}
}

const SALVAGE_ROUNDS = 6;

/**
 * Drops list items and unknown keys that fail validation, then validates again. Any other invalid
 * field, or an answer whose every change was dropped, yields null. The dropped paths are returned
 * as a warning so the receipt shows what was not saved.
 */
export function salvageStateExtractionResult(text: string): ParsedStateExtraction | null {
	let raw: unknown;
	try { raw = normalizedStateExtraction(text); } catch { return null; }
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const root = raw as Record<string, unknown>;
	const candidate = structuredClone(Object.prototype.hasOwnProperty.call(root, 'update') ? root : { update: root });
	const misplaced = removeMisplacedMechanics(candidate.update);
	const dropped: string[] = [];
	for (let round = 0; round < SALVAGE_ROUNDS; round += 1) {
		const result = strictExtractedUpdateSchema.safeParse(candidate);
		if (result.success) {
			const operationCount = turnUpdateOperationCount(result.data.update);
			const dueEventFeedback = result.data.dueEventFeedback ?? [];
			if (dropped.length && operationCount === 0 && dueEventFeedback.length === 0) return null;
			return { update: result.data.update, dueEventFeedback, operationCount,
				warnings: [...misplaced, ...(dropped.length ? [`Dropped malformed extraction items: ${dropped.slice(0, 12).join(', ')}`] : [])] };
		}
		const removals = new Map<string, { list: unknown[]; index: number; label: string }>();
		for (const issue of result.error.issues) {
			if (issue.code === 'unrecognized_keys') {
				const target = valueAtPath(candidate, issue.path);
				if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
				for (const key of issue.keys) {
					delete (target as Record<string, unknown>)[key];
					dropped.push([...issue.path, key].join('.'));
				}
				continue;
			}
			const at = issue.path.findIndex(segment => typeof segment === 'number');
			if (at < 0) return null;
			const list = valueAtPath(candidate, issue.path.slice(0, at));
			if (!Array.isArray(list)) return null;
			const listPath = issue.path.slice(0, at).join('.');
			const index = issue.path[at] as number;
			removals.set(`${listPath}#${index}`, { list, index, label: `${listPath}[${index}]` });
		}
		for (const removal of [...removals.values()].sort((left, right) => right.index - left.index)) {
			removal.list.splice(removal.index, 1);
			dropped.push(removal.label);
		}
	}
	return null;
}

function valueAtPath(root: unknown, path: readonly PropertyKey[]): unknown {
	let current = root;
	for (const segment of path) {
		if (current === null || typeof current !== 'object') return undefined;
		current = (current as Record<PropertyKey, unknown>)[segment];
	}
	return current;
}

export function buildStateExtractionRepairPrompt(input: {
	scenePrior?: ClassifierPrior;
	campaignMetadata?: unknown;
	dueEventCandidates?: DueEventCandidate[];
	playerText: string;
	narration: string;
	attemptedOutput?: string | null;
	validationError?: string | null;
	attempt?: number;
	characters?: CharacterContextRecord[];
	agreements?: AgreementContextRecord[];
	locations?: LocationIdentityRecord[];
	factions?: LocationIdentityRecord[];
	items?: GameplayItemRecord[];
	narratorChanges?: readonly string[];
}): string {
	const clip = (value: string, max: number) => toWellFormedText(value).trim().slice(0, max);
	if (input.scenePrior) return [
		buildStateExtractionPrompt(input.playerText, input.narration, sceneResponseSchema(), input.characters, input.agreements,
			input.locations, input.factions, input.campaignMetadata, input.dueEventCandidates, input.items, input.narratorChanges, input.scenePrior),
		'Repair the extraction. Validation error: ' + clip(input.validationError ?? '', 500),
	].join('\n\n');
	return [
		'Return one strict JSON object with root keys "update" and "dueEventFeedback".',
		'Keep only explicit durable changes from this turn. Omit unsupported fields and enum values. Return {"update":{}} when nothing durable changed.',
		input.attempt && input.attempt > 1 ? `Compact recovery attempt ${input.attempt}.` : 'Repair the prior invalid extraction.',
		input.validationError ? `Validation error: ${clip(input.validationError, 800)}` : '',
		EXTRACTION_SHAPE_INSTRUCTION,
		buildCharacterCreationInstructions(input.factions, input.narration),
		campaignStateExtractionContext(input.campaignMetadata),
		NPC_AGENCY_EXTRACTION_INSTRUCTION,
		ACTOR_KNOWLEDGE_EXTRACTION_INSTRUCTION,
		GAMEPLAY_EFFECT_EXTRACTION_INSTRUCTION,
		buildClassifierCharacterContext(input.characters ?? [], input.playerText, input.narration),
		buildGameplayStatePacket(input.characters ?? [], input.items ?? [], input.campaignMetadata, input.playerText, input.narration),
		buildClassifierAgreementContext(input.agreements),
		buildClassifierLocationContext(input.locations, input.narration),
		input.dueEventCandidates?.length ? `Due event candidates: ${JSON.stringify(input.dueEventCandidates.slice(0, 16).map(item => ({ id: item.id, title: item.title, body: clip(item.body, 220) })))}. Return realized, signal, deferred, or uncertain with an exact final narration evidenceSpan for realized outcomes; hypothetical or reported events are not realized.` : '',
		input.dueEventCandidates?.some(item => item.id.startsWith('faction_cue_'))
			? 'For faction_cue_ presentation checks, return signal with an exact narration evidenceSpan of at least 12 characters only if the cue is visible in this final narration. Otherwise return deferred or uncertain. Never mark a faction_cue_ as realized.' : '',
		renderNarratorChangesForExtraction(input.narratorChanges),
		`Player action:\n${clip(input.playerText, 2_000)}`,
		`Narration:\n${stateExtractionNarration(input.narration)}`,
		`Prior output:\n${clip(input.attemptedOutput ?? '', 3_000) || '(empty)'}`,
	].filter(Boolean).join('\n\n');
}

export const DURABLE_STATE_SIGNAL_PATTERN = /\b(accepts?|allies?|arrives?|attacks?|betrays?|burns?|buys?|dead|dies?|discovers?|destroys?|enters?|exits?|finds?|gives?|gave|hands?|injures?|kills?|learns?|leaves?|locks?|moves?|oaths?|opens?|promises?|reveals?|sells?|steals?|takes?|travels?|unlocks?|wounds?)\b/i;
/** Gameplay consequences: any of these sends the turn to the Classifier for effects. */
export const GAMEPLAY_SIGNAL_PATTERN = /\b(damage[ds]?|heal(?:s|ed|ing)?|hp|hit points?|hurt|bleed(?:s|ing)?|poison(?:s|ed)?|drinks?|drank|consum(?:e|es|ed)|potions?|equip(?:s|ped)?|unequip(?:s|ped)?|wields?|donn(?:ed|ing)|loot(?:s|ed)?|spends?|spent|strikes?|struck|stabs?|stabbed|slash(?:es|ed)?|wounded|broken|fractured?|exhaust(?:ed|ion)|cursed?|cured?|restores?|restored|used up)\b/i;
const EXPLICIT_NO_DURABLE_STATE_PATTERN = /\b(no durable|no lasting|nothing lasting changes|nothing changes|remains unchanged|state does not change|without lasting change)\b/i;

export function shouldExtractDurableState(playerText: string, narration: string): boolean {
	const text = `${playerText}\n${narration}`;
	if (DURABLE_STATE_SIGNAL_PATTERN.test(text) || GAMEPLAY_SIGNAL_PATTERN.test(text) || text.includes('{{dice:') || text.includes('{{odds:')) return true;
	return !EXPLICIT_NO_DURABLE_STATE_PATTERN.test(text);
}
