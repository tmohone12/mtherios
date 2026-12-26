import type { APIProfile } from '$lib/types';

export interface ProviderSetupState {
	onboardingComplete: boolean;
	/** The server can run turns: every required model task is ready (settings.models.get). */
	serverReady: boolean;
}

/** A browser profile with a raw key. Kept for older callers; the setup gate reads the server. */
export function hasConfiguredProviderProfile(profiles: APIProfile[]): boolean {
	return profiles.some((profile) => Boolean(profile.apiKey?.trim()));
}

/**
 * Provider choosing is a first-run onboarding concern. Keys and models live on
 * the server, so setup is skipped whenever the server is already ready to play,
 * whatever this browser holds. Once onboarding has completed, new-story
 * creation stays focused on writing even if the server needs attention; that
 * is fixed in Settings → Models.
 */
export function shouldRequireProviderSetup(state: ProviderSetupState): boolean {
	return !state.onboardingComplete && !state.serverReady;
}

export interface OnboardingStepState {
	step: number;
	/** Onboarding finished before this wizard opened. */
	onboardedBefore: boolean;
	/** The server can run turns: every required model task is ready. */
	serverReady: boolean;
	storyTitle: string;
}

/** Whether Continue is available on a wizard step. Character and Lore are optional; only the Story title is required. */
export function onboardingCanContinue({ step, onboardedBefore, serverReady, storyTitle }: OnboardingStepState): boolean {
	switch (step) {
		case 0: return !shouldRequireProviderSetup({ onboardingComplete: onboardedBefore, serverReady });
		case 2: return Boolean(storyTitle.trim());
		default: return true;
	}
}
