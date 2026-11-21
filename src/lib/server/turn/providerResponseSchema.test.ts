import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStateExtractionResponseSchema } from './orchestrator';
import { generateServerTextWithMetrics, portableResponseSchema, resetResponseSchemaRefusals } from './provider';

describe('a provider that refuses the response schema', () => {
	const bodies: Array<Record<string, any>> = [];
	const options = () => ({
		profile: { providerType: 'openai', apiKey: 'unit-test-key' } as any,
		model: 'strict-dialect-model',
		system: 'Extract state.',
		prompt: 'Narration changed nothing.',
		responseSchema: { name: 'mtherios_state_patch', strict: true, schema: { type: 'object', properties: { update: { type: 'object' } } } },
	});
	const stub = (refuse: (body: Record<string, any>) => { status: number; text: string } | null) => vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		bodies.push(body);
		const refusal = refuse(body);
		if (refusal) return new Response(refusal.text, { status: refusal.status });
		return new Response(JSON.stringify({ choices: [{ message: { content: '{"update":{}}' } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), { status: 200, headers: { 'content-type': 'application/json' } });
	}));
	beforeEach(() => { bodies.length = 0; resetResponseSchemaRefusals(); });
	afterEach(() => { vi.unstubAllGlobals(); });

	it('is resent as a plain JSON object, and later requests skip the schema', async () => {
		stub(body => body.response_format?.type === 'json_schema'
			? { status: 400, text: `{"error":{"message":"'required' is required to be supplied and to be an array including every key in properties.","param":"schema"}}` } : null);
		const first = await generateServerTextWithMetrics(options());
		expect(first.text).toBe('{"update":{}}');
		expect(bodies.map(body => body.response_format.type)).toEqual(['json_schema', 'json_object']);
		await generateServerTextWithMetrics(options());
		expect(bodies.map(body => body.response_format.type)).toEqual(['json_schema', 'json_object', 'json_object']);
	});

	it('does not hide a 400 that is about something else', async () => {
		stub(() => ({ status: 400, text: '{"error":{"message":"maximum context length exceeded"}}' }));
		await expect(generateServerTextWithMetrics(options())).rejects.toMatchObject({ result: { statusCode: 400 } });
		expect(bodies).toHaveLength(1);
	});
});

describe('portableResponseSchema', () => {
	it('drops the propertyNames keyword that strict structured-output endpoints refuse', () => {
		expect(portableResponseSchema({
			type: 'object',
			properties: { costs: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: { type: 'number' } } },
			items: [{ type: 'object', propertyNames: { type: 'string' } }],
		})).toEqual({
			type: 'object',
			properties: { costs: { type: 'object', additionalProperties: { type: 'number' } } },
			items: [{ type: 'object' }],
		});
	});

	it('keeps a field that is itself named propertyNames', () => {
		const schema = { type: 'object', properties: { propertyNames: { type: 'string' } }, required: ['propertyNames'] };
		expect(portableResponseSchema(schema)).toEqual(schema);
	});

	it('leaves no propertyNames keyword in the turn-state extraction schema', () => {
		const sent = JSON.stringify(portableResponseSchema(buildStateExtractionResponseSchema().schema));
		expect(JSON.stringify(buildStateExtractionResponseSchema().schema)).toContain('"propertyNames"');
		expect(sent).not.toContain('"propertyNames"');
	});
});
