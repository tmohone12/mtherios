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
