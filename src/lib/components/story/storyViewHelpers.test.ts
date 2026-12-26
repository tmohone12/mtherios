import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const storyView = readFileSync(resolve('src/lib/components/story/StoryView.svelte'), 'utf8');
const actionInput = readFileSync(resolve('src/lib/components/story/ActionInput.svelte'), 'utf8');

describe('StoryView without browser suggestion helpers', () => {
	it('does not request suggestions after an adventure turn completes', () => {
		for (const removed of [
			'$lib/services/ai', 'Suggestion', 'suggestions', 'suggestionsLoading', 'suggestionRequestId',
			'suggestion-row', 'suggestion-chip', 'getServiceConfig', 'disableSuggestions', 'ai.suggestions', 'ai.helper.generate',
		]) {
			expect(storyView, removed).not.toContain(removed);
		}
		const turnEnd = storyView.slice(storyView.indexOf('function handleTurnEnd'), storyView.indexOf('function handleTurnClear'));
		expect(turnEnd).toContain('turnEndShouldScroll({ wasStreamed, originStoryId, currentStoryId: story.currentStory?.id })');
		expect(turnEnd).toContain('story.clearGmActivity()');
		expect(turnEnd).toContain('scrollToTurnStart()');
		expect(turnEnd).toContain('scrollToBottom(');
		expect(storyView).toContain('activeTurnStoryId = story.currentStory?.id');
		expect(storyView).toContain('window.dispatchEvent(new CustomEvent(\'mtherios:inject-input\'');
		expect(storyView).toContain('onTurnEnd={handleTurnEnd}');
		expect(storyView).toContain('onTurnStart={handleTurnStart}');
		expect(storyView).toContain('onTurnClear={handleTurnClear}');
		expect(storyView).toContain('ActionInput');
		expect(storyView).toContain('SceneImage');
		expect(storyView).toContain('speakerPortraitOptions');
	});

	it('keeps composer direction, free text, rolls and reconnect handling without helper fetches', () => {
		for (const kept of [
			"'free'", 'startTurn', 'handleSubmit', 'openModeSheet', 'syncTurnNow',
			'onTurnEnd?.(turn.narration)', 'mtherios:inject-input', 'rollDice', 'previewBackendTurn',
		]) {
			expect(actionInput, kept).toContain(kept);
		}
		expect(actionInput).not.toContain('suggestions');
		expect(actionInput).not.toContain('ai.helper.generate');
	});
});
