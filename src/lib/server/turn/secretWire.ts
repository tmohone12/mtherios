import { createHash } from 'node:crypto';

export const secretNoteDigest = (note: string) => createHash('sha256').update(note).digest('hex');

/** Inspect the actual dispatch, not the planner. Carry only its digest on the accepted result through Pi reuse. */
export function secretNoteOnWire(serialized: string): string | undefined {
	if (!serialized.includes('<secrets_surfacing>')) return;
	const { messages } = JSON.parse(serialized);
	if (!Array.isArray(messages)) return;
	for (const message of messages.slice().reverse()) {
		if (message.role !== 'user') continue;
		const parts = Array.isArray(message.content) ? message.content : [message.content];
		for (const part of parts) {
			const text = typeof part === 'string' ? part : part?.type === 'text' ? part.text : null;
			if (typeof text !== 'string') continue;
			const note = /<secrets_surfacing>\n([\s\S]+?)\n<\/secrets_surfacing>/.exec(text)?.[1];
			if (note) return secretNoteDigest(note);
		}
	}
}
