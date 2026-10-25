import { describe, expect, it } from 'vitest';
import { shouldRequireProviderSetup } from './onboardingFlow';

describe('shouldRequireProviderSetup', () => {
	it('requires provider setup only for first-time onboarding while the server cannot run turns', () => {
		expect(shouldRequireProviderSetup({ onboardingComplete: false, serverReady: false })).toBe(true);
	});

	it('skips setup when the server is ready, even though this browser holds no key', () => {
		expect(shouldRequireProviderSetup({ onboardingComplete: false, serverReady: true })).toBe(false);
	});

	it('never requires setup again once onboarding has completed', () => {
		expect(shouldRequireProviderSetup({ onboardingComplete: true, serverReady: false })).toBe(false);
		expect(shouldRequireProviderSetup({ onboardingComplete: true, serverReady: true })).toBe(false);
	});
});
