import { expect, it } from 'vitest';
import { z } from 'zod';
import { askJevArgsSchema } from './agentRuns';

it('keeps the planner-facing askJev limits aligned with validation', () => {
	const native = z.toJSONSchema(askJevArgsSchema) as unknown as { properties: {
		question: { maxLength: number }; options: { items: { properties: { description: { maxLength: number } } } } } };
	expect(native.properties.question.maxLength).toBe(300);
	expect(native.properties.options.items.properties.description.maxLength).toBe(200);
	const valid = { actorId: 'npc_1', question: 'Q'.repeat(300), options: [
		{ id: 'agree', description: 'A'.repeat(200) }, { id: 'decline', description: 'Decline politely.' } ] };
	expect(askJevArgsSchema.safeParse(valid).success).toBe(true);
	expect(askJevArgsSchema.safeParse({ ...valid, question: 'Q'.repeat(301) }).success).toBe(false);
	expect(askJevArgsSchema.safeParse({ ...valid, options: [{ ...valid.options[0], description: 'A'.repeat(201) }, valid.options[1]] }).success).toBe(false);
});
