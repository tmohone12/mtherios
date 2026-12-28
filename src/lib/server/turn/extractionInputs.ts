import type { ClassifierPrior } from '../scene/classifier';
import { loadCanonicalCharacters, loadClassifierAgreements, loadClassifierLocations, loadClassifierFactions, loadGameplayItems } from './context';

/** The worker and the interactive path must see the same pre-narration values. */
export async function extractionInputs(storyId: string, playerText: string, narration: string, prior?: ClassifierPrior) {
	if (prior) {
		const { characters, agreements, locations, factions, items } = prior;
		return { characters, agreements, locations, factions, items };
	}
	return {
		characters: await loadCanonicalCharacters(storyId),
		agreements: await loadClassifierAgreements(storyId, `${playerText}\n${narration}`),
		locations: await loadClassifierLocations(storyId),
		factions: await loadClassifierFactions(storyId),
		items: await loadGameplayItems(storyId),
	};
}
