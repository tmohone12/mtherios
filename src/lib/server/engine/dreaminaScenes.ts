import { and, eq, inArray, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { DREAMINA_IMAGE, dreaminaApproval, dreaminaHistory, dreaminaIllustration, dreaminaLookup, dreaminaQuote,
	imageModels, supportsImageModel, type DreaminaIllustration, type ImageProvider } from '$lib/contracts/dreamina';
import { getDb } from '$lib/server/db/client';
import { entities, storyEntries } from '$lib/server/db/schema';
import { playerTranscriptCondition } from '$lib/server/memory/retrieval';
import { asList, asObject, downloadIllustration, DreaminaError, dreaminaUrl, personalSpace, runDreamina, textValue, type Data, type RunCli } from './dreaminaCli';
import { portraitAssetUrl } from './portraitAssetPortability';
import { findImageAssetForJob, storeImageAsset } from './imageAssets';
import { generateImage, imageAccount, type ImageAccount } from './imageProviders';

type Scene = Data & {
	id: string; story_id: string; shelf_id: string; entry_id: string; account_hash: string;
	entity_id?: string; target_kind?: 'scene' | 'portrait' | 'location'; target_version?: number;
	canvas_id: string; canvas_url?: string; node_id?: string; model: string; quote_version?: string;
	prompt: string; asset_id?: string; message?: string; credit_limit?: number; state: DreaminaIllustration['state'];
};
const jobs = new Map<string, Promise<void>>();
const safeMessage = (err: unknown) => err instanceof DreaminaError ? err.message : 'No result was confirmed. Check this request before starting another.';
const reference = (row: Scene) => ['--project-id', row.canvas_id, '--node-id', row.node_id!];
const permitted = (row: Scene, digest: string) => {
	if (row.account_hash !== digest) throw new DreaminaError('Reconnect the Dreamina account that created this illustration.');
};
function verifyBilling(response: Data, accountHash: string) {
	if (!response.consumptionSubject) return;
	const subject = asObject(response.consumptionSubject);
	if (subject.teamId || !['personal','user'].includes(textValue(subject.kind).toLowerCase()) ||
		createHash('sha256').update(textValue(subject.userId)).digest('hex') !== accountHash) {
		throw new DreaminaError('Dreamina returned a different billing account. Review your personal space.');
	}
}

export function readDreaminaPrice(result: Data, nodeId: string, account: string) {
	verifyBilling(result, account);
	const [item, extra] = asList(result.items);
	const limit = result.totalMaxCredits;
	if (!item || item.nodeId !== nodeId || extra || item.error || result.confirmable === false ||
		typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0 || !Number.isInteger(result.draftVersion)) {
		throw new DreaminaError('Dreamina did not provide a usable price for this image. No generation was submitted.');
	}
	return { limit, version: String(result.draftVersion) };
}

/** Bind a single-use confirmation to the saved draft and its billing account. Recheck every approval. */
export async function confirmDreaminaPrice(row: Scene, run: RunCli = runDreamina) {
	const current = readDreaminaPrice(await run(['node','quote', ...reference(row)]), row.node_id!, row.account_hash);
	if (current.version !== row.quote_version || current.limit > row.credit_limit!) {
		throw new DreaminaError('The price or draft changed. Prepare a fresh quote to review.');
	}
	const approval = await run(['node','confirm', ...reference(row), '--credit-ceiling', String(row.credit_limit)]);
	verifyBilling(approval, row.account_hash);
	const token = textValue(approval.creditConfirmationToken);
	if (!token || approval.creditCeiling !== row.credit_limit) throw new DreaminaError('The credit limit could not be confirmed.');
	return token;
}

function providerOf(row: Scene): ImageProvider {
	if (row.account_hash.startsWith('openai:')) return 'openai';
	if (row.account_hash.startsWith('openrouter:')) return 'openrouter';
	return 'dreamina';
}

function reviewOf(row: Scene) {
	return createHash('sha256').update(JSON.stringify([row.id, row.story_id, row.entry_id, row.entity_id,
		row.target_kind, row.target_version, row.account_hash, row.model, row.prompt, row.canvas_id])).digest('hex');
}

function present(row: Scene) {
	const provider = providerOf(row);
	const url = row.asset_id ? portraitAssetUrl(row.asset_id, { projectId: row.shelf_id, gameId: row.story_id }) : undefined;
	return dreaminaIllustration.parse({
		provider, model: row.model, review: provider !== 'dreamina' && row.state === 'quoted' ? reviewOf(row) : undefined,
		id: row.id, state: row.state, entryId: row.entry_id ?? row.entity_id, kind: row.target_kind, asset: url,
		creditLimit: row.credit_limit ?? undefined, prompt: row.state === 'quoted' ? row.prompt : undefined,
		canvas: dreaminaUrl(row.canvas_url), message: row.message ?? (row.state === 'running' && !jobs.has(row.id) ? 'Check this saved request to resume progress.' : undefined),
	});
}

const select = sql`select d.*, s.shelf_id from dreamina_scenes d join stories s on s.id=d.story_id
	left join story_entries on story_entries.id=d.entry_id and story_entries.story_id=d.story_id
		and story_entries.type='narration' and ${playerTranscriptCondition()}
	left join entities on entities.id=d.entity_id and entities.story_id=d.story_id and entities.visibility in ('public','player_known')
	where (story_entries.id is not null or entities.id is not null)`;
async function getScene(storyId: string, id: string) {
	const find = () => getDb().execute(sql`${select} and d.id=${id} and d.story_id=${storyId}`);
	let [row] = await find();
	// Drafting and price checks run synchronously, with individual 30s CLI timeouts.
	// An interrupted check must never advance to submission after the user retries.
	if (row && (row.state === 'draft' || row.state === 'checking') && Date.parse(String(row.updated_at)) < Date.now() - 300_000) {
		await getDb().execute(sql`update dreamina_scenes set state='failed',updated_at=now(),
			message='The price check was interrupted. No generation was submitted. Get a fresh price to continue.'
			where id=${id} and state in ('draft','checking') and updated_at < now()-interval '5 minutes'`);
		[row] = await find();
	}
	if (!row) throw new DreaminaError('This image request is unavailable in this story.');
	return row as Scene;
}
async function assertPassage(storyId: string, entryId: string) {
	const [entry] = await getDb().select({ id: storyEntries.id }).from(storyEntries).where(and(
		eq(storyEntries.storyId, storyId), eq(storyEntries.id, entryId), eq(storyEntries.type, 'narration'), playerTranscriptCondition(),
	)).limit(1);
	if (!entry) throw new DreaminaError('Choose a saved, player-visible passage to illustrate.');
}

async function entityVersion(storyId: string, entityId: string, kind: string) {
	const [entity] = await getDb().select({ version: entities.serverVersion }).from(entities).where(and(
		eq(entities.storyId, storyId), eq(entities.id, entityId), eq(entities.type, kind === 'portrait' ? 'character' : 'location'),
		eq(entities.status, 'active'), inArray(entities.visibility, ['public', 'player_known']),
	)).limit(1);
	if (!entity) throw new DreaminaError('Choose an active, player-visible character or place in this story.');
	return entity.version;
}

async function fail(id: string, message: string) {
	await getDb().execute(sql`update dreamina_scenes set state='failed', message=${message},updated_at=now() where id=${id} and state<>'complete'`);
}

async function prepare(storyId: string, input: unknown) {
	const request = dreaminaQuote.parse(input);
	const { id, prompt } = request;
	const entryId = 'entryId' in request ? request.entryId : null;
	const target = 'entityId' in request ? request : null;
	const kind = target?.kind ?? 'scene';
	const version = target ? await entityVersion(storyId, target.entityId, kind) : null;
	if (entryId) await assertPassage(storyId, entryId);
	const { provider } = request;
	const api = provider !== 'dreamina';
	const { digest } = api ? imageAccount(provider) : await personalSpace();
	const modelId = request.model ?? imageModels[provider][0].model;
	const db = getDb();
	const [prior] = api ? [] : await db.execute(sql`select canvas_id,canvas_url from dreamina_scenes
		where story_id=${storyId} and account_hash=${digest} and canvas_url is not null order by created_at desc limit 1`);
	const project = prior ? String(prior.canvas_id) : randomUUID();
	const [claimed] = await db.execute(sql`insert into dreamina_scenes(id,story_id,entry_id,entity_id,target_kind,target_version,account_hash,prompt,model,canvas_id,canvas_url,state)
		values(${id},${storyId},${entryId},${target?.entityId ?? null},${kind},${version},${digest},${prompt},${modelId},${project},${prior?.canvas_url ?? null},${api ? 'quoted' : 'draft'})
		on conflict(id) do nothing returning id`);
	if (!claimed) {
		const earlier = await getScene(storyId, id);
		if (earlier.account_hash !== digest || earlier.model !== modelId) throw new DreaminaError('Use a new request for a different account or model.');
		if (earlier.prompt !== prompt || earlier.entry_id !== entryId || (earlier.entity_id ?? null) !== (target?.entityId ?? null) || earlier.target_kind !== kind) throw new DreaminaError('Use a new request for a different picture.');
		return present(earlier);
	}
	// For APIs the required canvas UUID is only a local review nonce. No remote draft.
	if (api) return present(await getScene(storyId,id));
	try {
		// A dedicated, unbound canvas avoids changing the person's current Dreamina workspace.
		if (!prior) {
			const data = await runDreamina(['canvas','create','MythEngine illustrations','--project-id',project]);
			const canvas = asObject(data.project);
			const url = dreaminaUrl(canvas.webUrl);
			if (canvas.projectId !== project || !url) throw new DreaminaError('Dreamina did not confirm the new canvas.');
			await db.execute(sql`update dreamina_scenes set canvas_url=${url} where id=${id}`);
		}
		const { model, resolution } = DREAMINA_IMAGE;
		const ratio = kind === 'portrait' ? '3:4' : DREAMINA_IMAGE.ratio;
		const created = await runDreamina(['node','create','image','--project-id', project, '--mode','t2i',
			'--model',model,'--ratio',ratio,'--resolution',resolution,'--count','1','--prompt=' + prompt,
			'--title','Journal illustration','--update-id',id]);
		const node = asObject(created.node);
		const nodeId = textValue(node.nodeId);
		if (!nodeId || (node.projectId && node.projectId !== project) || created.submission) throw new DreaminaError('The Dreamina draft could not be verified.');
		await db.execute(sql`update dreamina_scenes set node_id=${nodeId} where id=${id}`);
		const price = readDreaminaPrice(await runDreamina(['node','quote','--project-id',project,'--node-id',nodeId]), nodeId, digest);
		await db.execute(sql`update dreamina_scenes set credit_limit=${price.limit},quote_version=${price.version},state='quoted',updated_at=now() where id=${id} and state='draft'`);
	} catch (err) { await fail(id, safeMessage(err)); }
	return present(await getScene(storyId,id));
}

export function completedResource(operation: Data) {
	const done = ['success','succeeded','completed','complete','ready'];
	const terminal = ['failed','cancelled','canceled','rejected','denied'];
	const state = textValue(operation.state).toLowerCase();
	const items = asList(operation.resources);
	if (terminal.includes(state) || items.some(item => terminal.includes(textValue(item.state).toLowerCase()))) return { failed: true };
	if (done.includes(state)) {
		const resource = items.find(item => done.includes(textValue(item.state).toLowerCase()));
		if (resource && textValue(resource.resourceId)) return { id: textValue(resource.resourceId) };
	}
	return {};
}

async function finish(row: Scene, account?: ImageAccount) {
	const scope = { projectId: row.shelf_id, gameId: row.story_id };
	const provider = providerOf(row);
	const originJobId = provider + ':' + row.id;
	let asset = await findImageAssetForJob(scope, originJobId);
	if (!asset && provider !== 'dreamina') {
		// Check/resume have no account capability. A crash cannot replay a paid POST.
		if (!account) {
			if (Date.parse(String(row.updated_at)) < Date.now() - 300_000) {
				await fail(row.id, 'No image was recovered. Check provider billing before starting another request.');
				return;
			}
			throw new DreaminaError('No saved image yet. Check again in five minutes.');
		}
		const bytes = await generateImage(account, row.model, row.prompt, row.target_kind === 'portrait');
		await getScene(row.story_id, row.id);
		asset = await storeImageAsset({ ...scope, bytes, originJobId, visibility: 'public', provider, model: row.model });
	} else if (!asset) {
		permitted(row,(await personalSpace()).digest);
		const result = await runDreamina(['operation','wait',row.id,'--project-id',row.canvas_id,'--timeout','4m'], 250000);
		const resource = completedResource(result);
		if (resource.failed) { await fail(row.id,'Dreamina did not complete the illustration. Check the canvas for details.'); return; }
		if (!resource.id) throw new DreaminaError('This request is still waiting for a finished picture. Check again later.');
		if (row.entry_id) await assertPassage(row.story_id, row.entry_id);
		const bytes = await downloadIllustration(row.canvas_id, resource.id);
		asset = await storeImageAsset({ ...scope, bytes, originJobId, visibility: 'public', provider: 'dreamina', model: row.model });
	}
	let message: string | null = null;
	if (row.entity_id && row.target_version !== undefined) {
		// The story might have changed since the quote. Never overwrite a newer edit.
		const { patchWorldRecord } = await import('./worldRecords');
		const { MutationError } = await import('./mutationSafety');
		const portrait = row.target_kind === 'portrait';
		const key = portrait ? 'portrait' : 'picture';
		const url = portraitAssetUrl(asset.id, scope);
		const [current] = await getDb().select({ state: entities.state }).from(entities)
			.where(and(eq(entities.storyId, row.story_id), eq(entities.id, row.entity_id))).limit(1);
		if (current?.state[key] !== url) {
			try {
				await patchWorldRecord(row.story_id, portrait ? 'characters' : 'locations', row.entity_id, {
					updates: { state: { [key]: url } }, expectedVersion: row.target_version,
					jsonMode: 'merge', reason: portrait ? 'Journal portrait' : 'Journal location picture',
				}, { role: 'client', id: originJobId });
			} catch (err) {
				if (!(err instanceof MutationError) || err.code !== 'REVISION_CONFLICT') throw err;
				message = 'This record changed. Its newer picture was kept.';
			}
		}
	}
	await getDb().execute(sql`update dreamina_scenes set asset_id=${asset.id},state='complete',message=${message},updated_at=now() where id=${row.id}`);
}

function watch(row: Scene, account?: ImageAccount) {
	if (jobs.has(row.id)) return;
	const task = finish(row, account).catch(async err => {
		if (account && err instanceof DreaminaError) return fail(row.id, err.message);
		const message = safeMessage(err);
		// Keep the original submission time so repeated checks cannot extend recovery indefinitely.
		await getDb().execute(sql`update dreamina_scenes set message=${message} where id=${row.id} and state='running'`);
	}).catch(() => { /* The saved request can be checked without a second submission. */ }).finally(() => jobs.delete(row.id));
	jobs.set(row.id, task);
}

async function generate(storyId: string, input: unknown) {
	const approval = dreaminaApproval.parse(input);
	const { id, provider } = approval;
	const row = await getScene(storyId,id);
	if (provider !== providerOf(row)) throw new DreaminaError('Review the selected image provider again.');
	if (row.state !== 'quoted') return present(row);
	if (row.entry_id) await assertPassage(storyId, row.entry_id);
	if (row.entity_id && row.target_version !== await entityVersion(storyId, row.entity_id, row.target_kind!)) {
		await getDb().execute(sql`update dreamina_scenes set state='failed',message='This record changed. Review a new request before generating.' where id=${id} and state='quoted'`);
		return present(await getScene(storyId, id));
	}
	if (approval.provider !== 'dreamina') {
		const account = imageAccount(approval.provider);
		if (row.account_hash !== account.digest || !supportsImageModel(approval.provider, row.model) || approval.review !== reviewOf(row)) {
			throw new DreaminaError('The account, model or request changed. Review a new request.');
		}
		const [claimed] = await getDb().execute(sql`update dreamina_scenes set state='running',updated_at=now()
			where id=${id} and story_id=${storyId} and state='quoted' and canvas_id=${row.canvas_id}
			and account_hash=${row.account_hash} and model=${row.model} and prompt=${row.prompt}
			and entry_id is not distinct from ${row.entry_id} and entity_id is not distinct from ${row.entity_id}
			and target_kind=${row.target_kind} and target_version is not distinct from ${row.target_version} returning id`);
		if (claimed) watch(row, account);
		return present(await getScene(storyId, id));
	}
	if (row.credit_limit !== approval.creditLimit || !row.node_id || row.model !== DREAMINA_IMAGE.model) throw new DreaminaError('Approve the displayed credit limit for this draft.');
	permitted(row,(await personalSpace()).digest);
	const [claim] = await getDb().execute(sql`update dreamina_scenes set state='checking',updated_at=now()
		where id=${id} and state='quoted' returning id`);
	if (!claim) return present(await getScene(storyId,id));
	let token;
	try {
		token = await confirmDreaminaPrice(row);
	} catch (err) {
		await fail(id, safeMessage(err));
		return present(await getScene(storyId,id));
	}
	// Commit the submission identity BEFORE calling the remote service. Even after a lost
	// connection or server restart, only read-only recovery may follow this transition.
	const [started] = await getDb().execute(sql`update dreamina_scenes set state='running',updated_at=now()
		where id=${id} and state='checking' returning id`);
	if (!started) throw new DreaminaError('This passage is no longer available.');
	try {
		const result = await runDreamina(['node','run',...reference(row),'--submit-id',id,'--credit-token',token], 75000);
		const [item] = asList(result.items);
		if (!item || item.submitId !== id || item.nodeId !== row.node_id || textValue(item.state).toLowerCase() !== 'accepted') {
			throw new DreaminaError('Dreamina did not confirm submission. Check the original request in your canvas.');
		}
		watch(row);
	} catch (err) {
		await getDb().execute(sql`update dreamina_scenes set message=${safeMessage(err)} where id=${id} and state='running'`);
	}
	return present(await getScene(storyId,id));
}

export async function dreaminaSceneCommand(storyId: string, name: string, args: unknown) {
	if (name === 'image.dreamina.quote') return prepare(storyId,args);
	if (name === 'image.dreamina.generate') return generate(storyId,args);
	if (name === 'image.dreamina.history') {
		const request = dreaminaHistory.parse(args);
		if ('entityId' in request) {
			const latest = await getDb().execute(sql`${select} and d.story_id=${storyId}
				and d.entity_id=${request.entityId} and d.target_kind=${request.kind} order by d.created_at desc limit 1`);
			return { pictures: latest.map(row => present(row as Scene)) };
		}
		const { entryIds } = request;
		if (!entryIds.length) return { pictures: [] };
		// Keep the last saved image visible while its replacement is being prepared.
		// Avoid sending a backlog of stale drafts or letting one entry crowd out the others.
		const rows = await getDb().execute(sql`with available as (
			${select} and d.story_id=${storyId}
			and d.entry_id in (${sql.join(entryIds.map(id => sql`${id}`), sql`,`)})
		), ranked as (
			select *, row_number() over(partition by entry_id order by created_at desc,id desc) as latest,
				row_number() over(partition by entry_id,state order by created_at desc,id desc) as latest_state
			from available
		) select * from ranked where latest=1 or (state='complete' and latest_state=1)
		order by created_at desc,id desc`);
		return { pictures: rows.map(row => present(row as Scene)) };
	}
	const { id } = dreaminaLookup.parse(args);
	const row = await getScene(storyId,id);
	if (name === 'image.dreamina.resume' && row.state === 'running' && !jobs.has(id)) {
		await getDb().execute(sql`update dreamina_scenes set message=null where id=${id} and state='running'`);
		watch(row);
		return present({ ...row, message: undefined });
	}
	return present(row);
}
