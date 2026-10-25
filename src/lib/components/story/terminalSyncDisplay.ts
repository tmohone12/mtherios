import type { Story } from '$lib/types';

export type TerminalSyncTone = 'connected' | 'pending' | 'repair' | 'offline' | 'synced';

export interface TerminalSyncDisplayInput {
	syncStatus?: Story['syncStatus'];
	gatewayConnected: boolean;
	pendingCount: number;
	repairCount: number;
}

export interface TerminalSyncDisplay {
	label: string;
	tone: TerminalSyncTone;
}

export function terminalSyncDisplay(input: TerminalSyncDisplayInput): TerminalSyncDisplay {
	if (input.repairCount > 0 || input.syncStatus === 'conflict') {
		return { label: 'needs repair', tone: 'repair' };
	}
	if (input.pendingCount > 0 || input.syncStatus === 'syncing') {
		return { label: 'syncing', tone: 'pending' };
	}
	if (input.gatewayConnected) {
		return { label: 'gateway connected', tone: 'connected' };
	}
	if (input.syncStatus === 'offline') {
		return { label: 'runtime required', tone: 'offline' };
	}
	return { label: input.syncStatus?.replace('-', ' ') || 'synced', tone: 'synced' };
}

/** StatusDot state for a sync tone: repair is an error; queued work or a missing runtime needs attention. */
export function terminalSyncDotState(tone: TerminalSyncTone): 'ok' | 'warn' | 'error' {
	if (tone === 'repair') return 'error';
	if (tone === 'pending' || tone === 'offline') return 'warn';
	return 'ok';
}
