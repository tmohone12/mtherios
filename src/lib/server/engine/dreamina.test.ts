import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { dreaminaApproval, dreaminaHistory, dreaminaQuote } from '$lib/contracts/dreamina';
import { DreaminaError, DreaminaSession, dreaminaUrl, personalSpace, type Data } from './dreaminaCli';
import { completedResource, confirmDreaminaPrice, readDreaminaPrice } from './dreaminaScenes';

const account = createHash('sha256').update('personal_id').digest('hex');
const quote = { items: [{ nodeId: 'node-1', maxCredits: 4 }], totalMaxCredits: 4, draftVersion: 7, confirmable: true,
	consumptionSubject: { kind: 'personal', userId: 'personal_id' } };
const scene = {
	id: '2f0a09ba-8fa0-42f0-9b5c-e336a0d99b98', story_id: 'test', entry_id: 'text', shelf_id: 'shelf',
	node_id: 'node-1', canvas_id: 'canvas', state: 'checking' as const, account_hash: account,
	credit_limit: 4, model: 'image', quote_version: '7', prompt: 'Evening at the quay',
};

describe('Dreamina session', () => {
	it('keeps device codes on the server, starts one waiter, and resolves only after CLI authorization', async () => {
		let finish!: (value: Data) => void;
		let signedIn = false;
		const link = 'https://dreamina.capcut.com/ai-tool/cli-auth-os?user_code=example';
		const run = vi.fn(async (args: string[]) => {
			if (args[0] === 'space') return { kind: 'personal', userId: 'owner', displayName: 'Illustrator' };
			if (args[1] === 'status') return { loggedIn: signedIn };
			if (args[1] === 'login') return { status: 'authorization_required', challenge: { verificationUriComplete: link, deviceCode: 'private' } };
			if (args[1] === 'wait') return new Promise<Data>(resolve => { finish = resolve; });
			throw new Error('unexpected command');
		});
		const session = new DreaminaSession(run);
		const [first, second] = await Promise.all([session.login(), session.login()]);
		expect(first).toEqual({ state: 'pending', link });
		expect(second).toEqual(first);
		expect((await session.status()).state).toBe('pending');
		expect(run.mock.calls.map(([args]) => args.slice(0,2).join(' '))).toEqual(['auth status','auth login','auth wait']);
		expect(run.mock.calls[1][0]).toContain('--no-browser');
		expect(run.mock.calls[2][0]).toContain('private');
		signedIn = true;
		finish({ status: 'logged_in' });
		await vi.waitFor(async () => expect(await session.status()).toEqual({ state: 'connected', name: 'Illustrator' }));
		await expect(session.command('settings.dreamina.disconnect', {})).rejects.toThrow();
	});

	it('does not connect to an arbitrary web host or use team billing', async () => {
		for (const url of ['javascript:example', 'http://dreamina.capcut.com/', 'https://dreamina.capcut.com.bad.test/', 'https://user@dreamina.capcut.com/']) {
			expect(dreaminaUrl(url)).toBeUndefined();
		}
		await expect(personalSpace(async () => ({ kind:'team',userId: 'person' }))).rejects.toThrow('personal space');
		expect((await new DreaminaSession(async () => { throw new DreaminaError('Missing', -1); }).status()).state).toBe('unavailable');
	});
});

describe('manual Dreamina generation', () => {
	it('scopes artwork to exactly one saved target without account or server data', () => {
		const target = { entityId: 'npc', kind: 'portrait' };
		const portrait = { ...target, id: scene.id, prompt: scene.prompt };
		expect(dreaminaQuote.safeParse(portrait).success).toBe(true);
		expect(dreaminaHistory.safeParse(target).success).toBe(true);
		expect(dreaminaQuote.safeParse({ ...portrait, kind: 'location' }).success).toBe(true);
		for (const extra of [{ entryId: 'wrong' }, { projectId: 'wrong' }, { kind: 'script' }, { account: 'wrong' }]) {
			expect(dreaminaQuote.safeParse({ ...portrait, ...extra }).success).toBe(false);
		}
	});

	it('takes only the chosen story passage and prompt from the browser', () => {
		expect(dreaminaQuote.safeParse({id:scene.id,entryId:'e',prompt:scene.prompt}).success).toBe(true);
		expect(dreaminaQuote.safeParse({id:scene.id,entryId:'e',prompt:scene.prompt,projectId:'elsewhere'}).success).toBe(false);
		expect(dreaminaApproval.safeParse({id:scene.id,creditLimit:4,run:true}).success).toBe(false);
		expect(dreaminaApproval.safeParse({id:scene.id,creditLimit:-1}).success).toBe(false);
		expect(dreaminaHistory.safeParse({entryIds:Array(121).fill('test')}).success).toBe(false);
	});

	it('refuses incomplete, multi-node and different-billing quotes', () => {
		expect(readDreaminaPrice(quote,'node-1',account)).toEqual({limit:4,version:'7'});
		for (const change of [{ items:[] },{ items:[...quote.items,...quote.items] },{ totalMaxCredits:-1 },
			{ confirmable:false },{consumptionSubject:{kind:'team',teamId:'test'}},{consumptionSubject:{kind:'personal',userId:'other'}}]) {
			expect(() => readDreaminaPrice({ ...quote,...change },'node-1',account)).toThrow();
		}
	});
	it('does not request credit confirmation after the draft or price changes', async () => {
		for (const change of [{totalMaxCredits: 5},{draftVersion: 8}]) {
			const run = vi.fn(async () => ({ ...quote, ...change }));
			await expect(confirmDreaminaPrice(scene,run)).rejects.toThrow('changed');
			expect(run).toHaveBeenCalledTimes(1);
		}
	});
	it('binds a fresh price check and server credit token to the approved amount', async () => {
		const run = vi.fn(async (args:string[]) => args[1]==='quote' ? quote : {creditCeiling:4,creditConfirmationToken:'temporary'});
		await expect(confirmDreaminaPrice(scene,run)).resolves.toBe('temporary');
		expect(run.mock.calls[1][0]).toEqual(['node','confirm','--project-id','canvas','--node-id','node-1','--credit-ceiling','4']);
	});
	it('requires completion of the operation and the actual image', () => {
		const resources = [{ state:'succeeded',resourceId:'image' }];
		expect(completedResource({state:'accepted',resources})).toEqual({});
		expect(completedResource({state:'completed',resources:[{state:'queued'}]})).toEqual({});
		expect(completedResource({state:'completed',resources})).toEqual({id:'image'});
		expect(completedResource({state:'failed',resources})).toEqual({failed:true});
	});
});
