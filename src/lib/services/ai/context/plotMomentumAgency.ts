const ACTION_VERBS = [
	'turns away',
	'turn away',
	'goes',
	'go',
	'returns',
	'return',
	'leaves',
	'leave',
	'enters',
	'enter',
	'writes',
	'write',
	'decides',
	'decide',
	'opens',
	'open',
	'sits',
	'sit',
	'takes',
	'take',
	'crosses',
	'cross',
	'summons',
	'summon',
	'moves',
	'move',
	'walks',
	'walk',
	'steps',
	'step',
	'remembers',
	'remember',
	'realizes',
	'realize',
	'knows',
	'know',
	'orders',
	'order',
	'commands',
	'command',
];

function actionPattern(): RegExp {
	return new RegExp(`\\b(aurion|you|he)\\s+(${ACTION_VERBS.join('|')})\\b`, 'gi');
}

function sentenceChunks(text: string): string[] {
	return text.match(/[^.!?]+[.!?]?/g) ?? [text];
}

function isConditionalPlayerSentence(sentence: string): boolean {
	return /\bif\s+(?:aurion|he|you|the player)\b/i.test(sentence) ||
		/\bonly if\s+(?:aurion|he|you|the player)\b/i.test(sentence) ||
		/\bunless\s+(?:the\s+)?player\b/i.test(sentence) ||
		/\bplayer[- ]dependent\b/i.test(sentence);
}

function isQuestionedKnowledge(sentence: string, index: number, actor: string, verb: string): boolean {
	if (actor.toLowerCase() !== 'you' || verb.toLowerCase() !== 'knows') return false;
	const before = sentence.slice(Math.max(0, index - 24), index).toLowerCase();
	return /\b(what|whether|if|who|why|how|when|where)\s+$/.test(before);
}

export function describesForcedPlayerAction(text: string): boolean {
	for (const sentence of sentenceChunks(text)) {
		if (isConditionalPlayerSentence(sentence)) continue;
		for (const match of sentence.matchAll(actionPattern())) {
			if (isQuestionedKnowledge(sentence, match.index ?? 0, match[1], match[2])) continue;
			return true;
		}
	}
	return false;
}
