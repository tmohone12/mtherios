import { describe, expect, it } from 'vitest';
import { onboardingCanContinue, shouldRequireProviderSetup } from './onboardingFlow';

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

describe('onboardingCanContinue', () => {
	it('allows Continue from the optional character and Lore steps with nothing filled in', () => {
		const state = { onboardedBefore: false, serverReady: false, storyTitle: '' };
		expect(onboardingCanContinue({ ...state, step: 1 })).toBe(true);
		expect(onboardingCanContinue({ ...state, step: 3 })).toBe(true);
		expect(onboardingCanContinue({ ...state, step: 4 })).toBe(true);
	});

	it('requires only a non-blank story title on the Story step', () => {
		const state = { onboardedBefore: false, serverReady: false };
		expect(onboardingCanContinue({ ...state, step: 2, storyTitle: '' })).toBe(false);
		expect(onboardingCanContinue({ ...state, step: 2, storyTitle: '   ' })).toBe(false);
		expect(onboardingCanContinue({ ...state, step: 2, storyTitle: 'The Ashen Court' })).toBe(true);
	});

	it('lets Continue leave the Connect step before a narrator is ready', () => {
		expect(onboardingCanContinue({ step: 0, onboardedBefore: false, serverReady: false, storyTitle: '' })).toBe(true);
		expect(onboardingCanContinue({ step: 0, onboardedBefore: false, serverReady: true, storyTitle: '' })).toBe(true);
		expect(onboardingCanContinue({ step: 0, onboardedBefore: true, serverReady: false, storyTitle: '' })).toBe(true);
	});
});
