/**
 * Browser AI assistants — Mtherios
 *
 * Optional helpers the browser asks for: player suggestions and story setup
 * assist. They run on the server (ai.helper.generate) with the server's model,
 * key and saved prompt; this browser holds no provider key. Story turns,
 * extraction, chapters, arcs, sagas and world processing are server jobs;
 * nothing here writes campaign state on its own.
 */

import { SuggestionsService } from './generation/SuggestionsService';
import { StorySetupAssistService } from './generation/StorySetupAssistService';

let _suggestions: SuggestionsService;
let _storySetupAssist: StorySetupAssistService;

export const ai = {
	get suggestions() { return _suggestions ??= new SuggestionsService(); },
	get storySetupAssist() { return _storySetupAssist ??= new StorySetupAssistService(); },
};
