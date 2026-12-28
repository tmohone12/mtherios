import { json, type RequestEvent, type RequestHandler } from '@sveltejs/kit';
import { engineCommandRequestSchema } from '$lib/contracts/engine';
import { isLoreEditorCommand } from '$lib/contracts/loreEditors';
import { executeEngineCommand } from '$lib/server/engine/command';
import { apiError, readJson } from '$lib/server/memory/http';
import { browserOwnerContext,ownerHash } from '$lib/server/chatgpt/session';
import { localBrowserOwner,ownerCookie } from '$lib/server/chatgpt/http';
import {assistantConnectionCommands,assistantConnectionContext,parseAssistantConnection,assertAssistantConnection} from '$lib/server/engine/assistantConnection';

const loopback = ['127.0.0.1', '::ffff:127.0.0.1', '::1'];
const localHosts = ['127.0.0.1', 'localhost', '[::1]'];

function isLoreBrowser(event: RequestEvent) {
	const { headers } = event.request;
	const origin = headers.get('origin');
	const site = headers.get('sec-fetch-site');
	if (!origin || !['same-origin', 'none', null].includes(site)
		|| headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return false;
	if (origin === event.url.origin) return true;
	// The built adapter pins event.url to ORIGIN, usually 127.0.0.1. Accept
	// another loopback name or a local Tailscale Serve proxy only when the
	// browser and original request authority agree on the exact origin.
	if (!localHosts.includes(event.url.hostname) || !loopback.includes(event.getClientAddress())) return false;
	try {
		const address = new URL(origin);
		if (address.origin !== origin || address.host !== headers.get('host')?.toLowerCase()) return false;
		if (localHosts.includes(address.hostname)) {
			return address.protocol === event.url.protocol && address.port === event.url.port;
		}
		return site === 'same-origin' && address.protocol === 'https:' && address.hostname.endsWith('.ts.net')
			&& headers.get('x-forwarded-proto') === 'https';
	} catch {
		return false;
	}
}

export const POST: RequestHandler = async (event) => {
	try {
		const command = await readJson(event, engineCommandRequestSchema);
		const lore = isLoreEditorCommand(command.command);
		if (lore || command.command === 'world.delivery' || command.command === 'world.rival' || command.command.startsWith('scene.')) {
			// The original, full author commands remain direct-local CLI only.
			const headers = event.request.headers;
			const loreEditorAuthor = lore && isLoreBrowser(event);
			const localDeliveryAuthor = event.url.hostname === '127.0.0.1'
				&& loopback.includes(event.getClientAddress())
				&& !['origin', 'sec-fetch-site', 'forwarded', 'x-forwarded-for', 'x-forwarded-host'].some(key => headers.has(key));
			if (lore && !loreEditorAuthor && !localDeliveryAuthor) {
				return json({ error: 'Open Lore in this app to edit this story.' }, { status: 403 });
			}
			return json(await executeEngineCommand(command, { localDeliveryAuthor, loreEditorAuthor }), {
				headers: { 'cache-control': 'private, no-store' },
			});
		}
		const cookie=event.cookies.get(ownerCookie);
		let owner=cookie?ownerHash(cookie):undefined;
		if(command.command.startsWith('assistant.'))owner=localBrowserOwner(event,!['assistant.conversation.list','assistant.conversation.read'].includes(command.command));
		if(assistantConnectionCommands.has(command.command)){
			const {connection,...args}=command.args;
			const selected=parseAssistantConnection(connection,args.projectId,args.gameId);
			return json(await browserOwnerContext.run(owner!,()=>assistantConnectionContext.run(selected,async()=>{
				await assertAssistantConnection(selected.projectId,selected.gameId);
				return executeEngineCommand({...command,args});
			})));
		}
		return json(await browserOwnerContext.run(owner!,()=>executeEngineCommand(command)));
	} catch (error) {
		return apiError(error);
	}
};
