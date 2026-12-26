import assert from 'node:assert/strict';
import { compactPortrayalMarkdown, exportCharacterMarkdown, parseCharacterMarkdown } from './characterMarkdown.ts';

// Run with the repository suite or standalone under Node without project dependencies.
const { test }: { test: (name: string, fn: () => void) => void } = process.env.VITEST ? await import('vitest') : await import('node:test');

const personality = 'Unhurried by default.\n\n### Under pressure\n- Waits for an answer.\n  - Never mistakes silence for consent.';
const speechStyle = 'Speaks in short clauses.\n\n> “Not without a witness.”\n\n```text\n## Literal quotation\n```';
const state = { personality, speechStyle, id: 'npc_1', stats: { hp: 4 }, knownFacts: ['A'], relationship: { level: 2 }, goals: ['B'] };

test('round trips nested prose and voice as plain Markdown, including CRLF paste', () => {
	const exported = exportCharacterMarkdown(state);
	assert.ok(exported.ok === true, JSON.stringify(exported));
	const draft = exported.markdown;
	assert.equal(draft, `## Personality\n\n${personality}\n\n## Speech Style\n\n${speechStyle}`);
	assert.deepEqual(parseCharacterMarkdown(draft.replaceAll('\n', '\r\n'), {}), { ok: true, patch: { personality, speechStyle } });
	assert.deepEqual(parseCharacterMarkdown(draft, state), { ok: true, patch: {} });
});

test('applies only explicit changes; does not populate missing, alias or non-string values', () => {
	const existing = { ...state, speechStyle: null, voice: 'Legacy voice.', personality: `\r\n${personality.replaceAll('\n', '\r\n')}\r\n` };
	const exported = exportCharacterMarkdown(existing);
	assert.ok(exported.ok === true, JSON.stringify(exported));
	assert.equal(exported.markdown, `## Personality\n\n${personality}`);
	assert.deepEqual(parseCharacterMarkdown(exported.markdown, existing), { ok: true, patch: {} });
	assert.deepEqual(exportCharacterMarkdown({ personality: 27, voice: 'Legacy voice.' }), { ok: true, markdown: '' });
	assert.deepEqual(parseCharacterMarkdown('## Personality\nNew.\n\nid: another\nhp: 0', existing), {
		ok: true, patch: { personality: 'New.\n\nid: another\nhp: 0' },
	});
});

const collisions = [
	{
		field: 'Personality',
		classic: { personality: 'Patient.\n## Speech Style\nWait for evidence.' },
		unsafeDraft: '## Personality\n\nPatient.\n## Speech Style\nWait for evidence.',
	},
	{
		field: 'Speech Style',
		classic: { speechStyle: 'Patient.\n## Personality\nWait for evidence.' },
		unsafeDraft: '## Speech Style\n\nPatient.\n## Personality\nWait for evidence.',
	},
];

for (const { field, classic, unsafeDraft } of collisions) {
	test(`blocks export when Classic ${field} would decode as both fields`, () => {
		const result = exportCharacterMarkdown(classic);
		assert.notEqual(result, unsafeDraft);
		assert.ok(result.ok === false, JSON.stringify(result));
		assert.equal('markdown' in result, false);
		assert.match(result.error, /Classic fields/);
	});

	test(`rejects applying an edited unsafe export from Classic ${field}`, () => {
		const result = parseCharacterMarkdown(unsafeDraft.replace('Patient.', 'Reserved.'), classic);
		assert.ok(result.ok === false, JSON.stringify(result));
		assert.equal('patch' in result, false);
		assert.match(result.error, /Classic fields/);
	});
}

test('blocks other unsupported Classic section syntax, including when both fields exist', () => {
	for (const classic of [
		{ personality: collisions[0].classic.personality, speechStyle },
		{ personality, speechStyle: collisions[1].classic.speechStyle },
		{ personality: 'Patient.\n## Personality\nWait for evidence.' },
		{ speechStyle: 'Patient.\n# Quotation\nWait for evidence.' },
		{ personality: 'Patient.\n===\nWait for evidence.' },
		{ speechStyle: '~~~text\n## Personality' },
	]) {
		const exported = exportCharacterMarkdown(classic);
		assert.ok(exported.ok === false, JSON.stringify(classic));
		assert.equal('markdown' in exported, false);
		assert.match(exported.error, /Classic fields/);
		const applied = parseCharacterMarkdown('## Personality\nReserved.', classic);
		assert.deepEqual(applied, { ok: false, error: exported.error });
	}
});

test('round trips literal section names in fences and edits without moving text between fields', () => {
	const personality = 'Patient.\n~~~text\n## Speech Style\nWait for evidence.\n~~~';
	const speechStyle = '### Cadence\n```text\n## Personality\nShort clauses.\n```';
	const classic = { personality, speechStyle };
	const exported = exportCharacterMarkdown(classic);
	assert.ok(exported.ok === true, JSON.stringify(exported));
	assert.deepEqual(parseCharacterMarkdown(exported.markdown, {}), { ok: true, patch: classic });
	assert.deepEqual(parseCharacterMarkdown(exported.markdown.replace('Patient.', 'Reserved.'), classic), {
		ok: true, patch: { personality: personality.replace('Patient.', 'Reserved.') },
	});
});

test('opens an empty Markdown draft and accepts an explicit voice-only paste', () => {
	assert.deepEqual(exportCharacterMarkdown({}), { ok: true, markdown: '' });
	assert.deepEqual(parseCharacterMarkdown('## Speech Style\r\nClipped.', {}), {
		ok: true, patch: { speechStyle: 'Clipped.' },
	});
});

test('rejects invalid documents atomically, even after a valid section', () => {
	for (const draft of [
		'', 'Plain text without a heading', '---\nid: other\n---\n## Personality\nNew.',
		'## Personality\nNew.\n## Speech Style\n  ', '## Personality\nNew.\n## Personality\nOther.',
		'## Personality\nNew.\n# Voice\nOther.', '## Personality\nNew.\n##Speech Style\nOther.',
		'## Personality\nNew.\nStats\n=====\nhp: 0', '## Personality\nNew.\n```text\n## Speech Style',
		...['ID', 'Stats', 'Known Facts', 'Relationships', 'Goals'].map(heading => `## Personality\nNew.\n## ${heading}\nInjected`),
	]) {
		const result = parseCharacterMarkdown(draft, state);
		assert.equal(result.ok, false, draft);
		assert.equal('patch' in result, false, draft);
	}
});


test('fits voice cues without splitting a list item from its nested qualifier', () => {
	const text = `- Counts pauses out loud.\n- Will repeat a warning ${'in very short clauses '.repeat(12)}\n  but never when it would reveal a source.`;
	assert.equal(compactPortrayalMarkdown(text, 200), '- Counts pauses out loud. [more authored text omitted]');
});

for (const parentIndent of [0, 1, 2, 3]) {
	for (const exception of ['### Exception', '- Exception']) {
		test(`keeps ${exception} with its parent at indent ${parentIndent}`, () => {
			const parent = '- Names the informant.';
			const nestedIndent = ' '.repeat(parentIndent + 2);
			const draft = (restriction: string) => `${' '.repeat(parentIndent)}${parent}\n${nestedIndent}${exception}\n${nestedIndent}${restriction}`;
			assert.equal(compactPortrayalMarkdown(draft(`Never when ${'any witness or suspicious stranger '.repeat(8)}is near.`), 200),
				'[more authored text omitted]');

			const restriction = 'Never when a witness is near.';
			const fitting = compactPortrayalMarkdown(draft(restriction), 200);
			assert.ok(fitting.includes(parent), fitting);
			assert.ok(fitting.includes(restriction), fitting);
		});
	}
}
