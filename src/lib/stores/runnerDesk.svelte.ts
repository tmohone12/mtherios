/**
 * Workshop tools stay off the player path until the person running the game turns them on.
 * The choice lives in this browser only. It is not story data.
 */

const STORAGE_KEY = 'mythengine.runnerDesk';

function readStored(): boolean {
	if (typeof localStorage === 'undefined') return false;
	try {
		return localStorage.getItem(STORAGE_KEY) === '1';
	} catch {
		return false;
	}
}

class RunnerDeskStore {
	/** Workshop tools, GM view, raw records, and token counts. Off until the runner turns them on. Starts off so the first paint matches the server. */
	toolsVisible = $state(false);
	/** The labeled desk beside Settings. */
	panelOpen = $state(false);

	/** Reads the saved choice after the page is in the browser. */
	hydrate() {
		this.toolsVisible = readStored();
	}

	openPanel() {
		this.panelOpen = true;
	}

	closePanel() {
		this.panelOpen = false;
	}

	setToolsVisible(on: boolean) {
		this.toolsVisible = on;
		if (typeof localStorage === 'undefined') return;
		try {
			localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
		} catch {
			// A blocked store still keeps the choice for this visit.
		}
	}
}

export const runnerDesk = new RunnerDeskStore();
