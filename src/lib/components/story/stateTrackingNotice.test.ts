import { describe, expect, it } from 'vitest';
import { stateTrackingNotice, type TurnStateStatus } from './stateTrackingNotice';

const ok: TurnStateStatus = { stateExtractionStatus: 'succeeded' };
const failed = (error: string | null = null): TurnStateStatus => ({ stateExtractionStatus: 'failed', stateExtractionError: error });
const providerError = 'Server LLM request failed (400): {"error":{"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"error\\":{\\"code\\":null,\\"message\\":\\"JSON schema keyword `propertyNames` is not supported for structured outputs\\",\\"param\\":\\"schema\\"}}","provider_name":"Meta"}}}';

describe('stateTrackingNotice', () => {
	it('says nothing while state is being saved, or after a single failure', () => {
		expect(stateTrackingNotice([])).toBeNull();
		expect(stateTrackingNotice([ok, ok, ok])).toBeNull();
		expect(stateTrackingNotice([ok, failed()])).toBeNull();
		expect(stateTrackingNotice([failed(), failed(), ok])).toBeNull();
	});

	it('warns once the newest turns have failed in a row, with the provider\'s own reason', () => {
		const notice = stateTrackingNotice([ok, failed(providerError), failed(providerError), failed(providerError)]);
		expect(notice?.failedTurns).toBe(3);
		expect(notice?.message).toContain('World state has not been saved for the last 3 turns.');
		expect(notice?.message).toContain('The Classifier model failed: JSON schema keyword `propertyNames` is not supported for structured outputs');
		expect(notice?.message).not.toContain('{"error"');
	});

	it('looks past turns that needed no update or are still being saved', () => {
		const pending: TurnStateStatus = { stateExtractionStatus: 'queued' };
		const none: TurnStateStatus = { stateExtractionStatus: 'skipped' };
		expect(stateTrackingNotice([failed('timeout'), none, null, failed('timeout'), pending])?.failedTurns).toBe(2);
	});

	it('uses a plain error as it is and caps a long outage', () => {
		expect(stateTrackingNotice([failed('Server LLM request timed out after 120000ms'), failed()])?.message).toContain('The Classifier model failed: Server LLM request timed out after 120000ms');
		expect(stateTrackingNotice(Array.from({ length: 40 }, () => failed()))?.message).toContain('the last 12 turns or more');
	});
});
