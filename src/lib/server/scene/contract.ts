import { z } from 'zod';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { dueEventFeedbackSchema, type DueEventCandidate } from '../events/dueEventFeedback';
import { asRecord } from '../values';

// Derive the instruction and wire contract together. Input mode keeps defaulted
// collections optional. A model should never have to fill a blank record.
function updateContract() {
	const { $schema: _version, ...schema } = z.toJSONSchema(worldStateUpdateSchema, { io: 'input' });
	const fields = asRecord(schema.properties);
	delete fields.threads;
	for (const [name, excluded] of [['characters', ['developments']], ['lorebook_entries', ['members_left','territory_lost']]] as const) {
		const row = asRecord(asRecord(asRecord(fields[name]).items).properties);
		for (const key of excluded) delete row[key];
	}
	const close = (node: unknown) => {
		if (!node || typeof node !== 'object') return;
		const record = asRecord(node);
		if (record.properties) record.additionalProperties = false;
		for (const child of Object.values(node)) close(child);
	};
	close(schema);
	return schema;
}

function envelope() {
	const { $schema: _version, ...feedback } = z.toJSONSchema(z.array(dueEventFeedbackSchema).max(16), {io:'input'});
	return {type:'object',additionalProperties:false,required:['update','dueEventFeedback'],
		properties:{update:updateContract(), dueEventFeedback:feedback}};
}
let cached: ReturnType<typeof envelope> | undefined;
export function sceneResponseSchema() {
	return cached ??= envelope();
}

// Zod strips unknown nested properties by default. Check the original before
// normalization so a misspelled field cannot vanish in a successful receipt.
function checkKeys(value: unknown, shape: unknown, path: string) {
	const node = asRecord(shape);
	if (Array.isArray(value)) {
		if (node.items) value.forEach((item,i) => checkKeys(item,node.items, path + '[' + i + ']'));
		return;
	}
	if (!value || typeof value !== 'object') return;
	const options = node.anyOf ?? node.oneOf;
	if (Array.isArray(options)) {
		const candidates = options.filter(choice => {
			const props = asRecord(asRecord(choice).properties);
			return Object.entries(props).every(([key, child]) => !Object.hasOwn(asRecord(child),'const')
				|| asRecord(child).const === asRecord(value)[key]);
		}).filter(choice => asRecord(choice).properties);
		if (candidates.length === 1) checkKeys(value,candidates[0],path);
		return;
	}
	if (!node.properties) return;
	const fields = asRecord(node.properties);
	for (const [key,child] of Object.entries(value)) {
		if (!Object.hasOwn(fields,key)) throw new Error('Unsupported classifier field ' + path + '.' + key);
		checkKeys(child,fields[key],path + '.' + key);
	}
}

export function checkSceneEnvelope(value: unknown, due: readonly DueEventCandidate[], narration: string) {
	checkKeys(value, sceneResponseSchema(), 'response');
	const raw = asRecord(value);
	if (!raw.update || !Array.isArray(raw.dueEventFeedback)) throw new Error('Expected update and dueEventFeedback');
	const feedback = z.array(dueEventFeedbackSchema).max(16).parse(raw.dueEventFeedback);
	const expected = new Set(due.map(row => row.id));
	for (const row of feedback) {
		if (!expected.delete(row.id)) throw new Error('Unknown or repeated due event ID');
		const quoted = row.outcome === 'realized' || row.outcome === 'signal';
		if (quoted ? !row.evidenceSpan.trim() || !narration.includes(row.evidenceSpan) : row.evidenceSpan !== '') {
			throw new Error('Invalid due event evidence span');
		}
	}
	if (expected.size) throw new Error('Missing due event feedback');
}

export function sceneFieldGuide() {
	const fields = asRecord(sceneResponseSchema().properties.update.properties);
	const shape = (name:string) => asRecord(asRecord(asRecord(fields[name]).items).properties);
	const keys = (name:string) => Object.keys(shape(name)).join(', ');
	const options = (name:string,key:string) => (asRecord(shape(name)[key]).enum as string[]).join('|');
	const example = { update:{ relationships:[{sourceName:'Nara', targetName:'Watch', type:'member-of',
		known_by:['Nara'], evidence:'Nara swears into the Watch.'}] }, dueEventFeedback:[] };
	checkSceneEnvelope(example, [], 'Nara swears into the Watch.');
	worldStateUpdateSchema.parse(example.update);
	return [
		'Return one JSON object with update and dueEventFeedback. Compare final narration with pre-turn facts. Only quote exact final prose. Notes guide attention. Record speech separately from its truth. A question leaves its premise open.',
		'Keep minimal, directed changes. Omit unchanged knowledge, guessed feelings, inferred kin labels and implicit religion. Never copy a profile. Leave ambiguous identities and identity changes for review.',
		'Allowed update fields: ' + Object.keys(fields).join(', ') + '.',
		'characters[]: ' + keys('characters') + '. eventMemory: {did:[],saw:[],knew:[],knows:[]}. Use evidence naming the actor. Clothing belongs in presentation. Party and affinity changes need explicit material evidence and affinity_reason for a nonzero delta.',
		'relationships[]: ' + keys('relationships') + '. type: ' + options('relationships','type') + '.',
		'agreements[]: ' + keys('agreements') + '. action: ' + options('agreements','action') + '. category: ' + options('agreements','category') + '. Cite exact evidence and existing IDs.',
		'timeline_events[]: ' + keys('timeline_events') + '. Supply title and status (' + options('timeline_events','status') + '). Schedule only actual commitments. story_beats[]: ' + keys('story_beats') + '. time_delta is a string.',
		'faction_standing[]: ' + keys('faction_standing') + '. One step (+1 or -1) per named faction only when acting as a body toward the player. A faction in lorebook_entries is an organized group. State strength only as explicit totals.',
		'Example of shape only (never copy): ' + JSON.stringify(example),
		'Empty result when there are no candidates: {"update":{},"dueEventFeedback":[]}. For every supplied ID report one outcome. Use an exact quote for signal or realized and an empty evidenceSpan for deferred or uncertain.',
	].join('\n');
}
