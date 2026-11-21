import { describe, expect, it, vi } from 'vitest';
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
vi.mock('$lib/server/engine/llmSettings', () => ({ resolveServiceGeneration: vi.fn() }));
import { parseStateExtractionResult } from './orchestrator';

describe('scene basics fallback text', () => {
	it('is accepted by the same parser as a Classifier answer', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ dueEventFeedback: [], update: {
			locations: [{ name: 'The Hall of the Three Thrones', entityId: 'hall', current: true }],
			characters: [{ name: 'Draqo', entityId: 'draqo', present: false }, { name: 'Vaeron Vaedar', entityId: 'vaeron', present: false, status: 'deceased' }],
		} }));
		expect(parsed.update.locations).toMatchObject([{ entityId: 'hall', current: true }]);
		expect(parsed.update.characters).toMatchObject([{ entityId: 'draqo', present: false }, { entityId: 'vaeron', status: 'deceased' }]);
	});
});
