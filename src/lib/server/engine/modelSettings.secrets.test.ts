import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * A key typed with a settings save reaches the config file only after the settings
 * transaction commits: a conflicting or invalid save must store nothing.
 */
const db = vi.hoisted(() => ({ calls: [] as string[], fail: null as Error | null }));
const emptyTable = () => ({ from: async () => [] });

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/db/client', () => ({
	getDb: () => ({
		select: emptyTable,
		transaction: async (work: (tx: unknown) => Promise<void>) => {
			db.calls.push('transaction:start');
			if (db.fail) throw db.fail;
			await work({ execute: async () => [], select: emptyTable });
			db.calls.push('transaction:commit');
		},
	}),
}));
vi.mock('./llmEnvironment', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./llmEnvironment')>();
	return {
		...actual,
		saveLocalApiKeyRefs: vi.fn(() => { db.calls.push('secrets'); }),
		// No environment defaults or real keys: the reload after a save must not read this machine's config.
		environmentServiceSetting: () => null,
		resolveApiKeyRef: () => '',
		apiKeyRefSource: () => ({ source: null, shadowedConfigValue: false }),
		listConfiguredKeyRefNames: () => [],
	};
});

import { saveLocalApiKeyRefs } from './llmEnvironment';
import { saveLegacyServicePatches, saveModelSettings } from './modelSettings';

const secrets = [{ ref: 'env:OPENROUTER_API_KEY', value: 'sk-or-typed' }];

afterEach(() => {
	db.calls = [];
	db.fail = null;
	vi.mocked(saveLocalApiKeyRefs).mockClear();
});

describe('model settings secrets ordering', () => {
	it('stores no key when the revision check fails', async () => {
		// The revision conflict is raised inside the transaction, against the reloaded (empty) snapshot.
		await expect(saveModelSettings({ expectedRevision: 'stale', secrets })).rejects.toThrow(/changed since they were loaded/);
		expect(db.calls).toEqual(['transaction:start']);
		expect(saveLocalApiKeyRefs).not.toHaveBeenCalled();
	});

	it('stores no key when the save is invalid', async () => {
		await expect(saveModelSettings({ secrets, roles: [{ role: 'gameMaster', profileId: 'missing', fallbackProfileIds: [], metadata: {} }] }))
			.rejects.toThrow(/Unknown profile "missing"/);
		expect(db.calls).toEqual(['transaction:start']);
		expect(saveLocalApiKeyRefs).not.toHaveBeenCalled();
	});

	it('stores the key exactly once, after the transaction commits', async () => {
		const view = await saveModelSettings({ secrets });
		expect(saveLocalApiKeyRefs).toHaveBeenCalledExactlyOnceWith(secrets);
		expect(db.calls).toEqual(['transaction:start', 'transaction:commit', 'secrets']);
		expect(JSON.stringify(view)).not.toContain('sk-or-typed');
	});

	it('applies the same order to legacy per-service patches', async () => {
		db.fail = new Error('database unavailable');
		await expect(saveLegacyServicePatches([{ serviceId: 'narrative', model: 'x' }], secrets)).rejects.toThrow(/database unavailable/);
		expect(saveLocalApiKeyRefs).not.toHaveBeenCalled();

		db.fail = null;
		db.calls = [];
		await expect(saveLegacyServicePatches([{ serviceId: 'continuityReview', model: 'x' }], secrets)).rejects.toThrow(/Unknown or retired model task/);
		expect(saveLocalApiKeyRefs).not.toHaveBeenCalled();

		db.calls = [];
		await saveLegacyServicePatches([], secrets);
		expect(saveLocalApiKeyRefs).toHaveBeenCalledExactlyOnceWith(secrets);
		expect(db.calls).toEqual(['transaction:start', 'transaction:commit', 'secrets']);
	});
});
