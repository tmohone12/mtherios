// Loaded only in the lifecycle harness's Node children, after PG migration.
import { appendFileSync } from 'node:fs';
import { Socket } from 'node:net';

const audit = process.env.LIFECYCLE_WIKI_AUDIT;
function blocked() {
	// Wiki search can swallow a failed request and return lexical results.
	appendFileSync(audit, 'X');
	throw Error('Child network access disabled during lifecycle replay');
}
Socket.prototype.connect = blocked;
globalThis.fetch = async (url, init) => {
	if (init?.method !== 'POST' || !/^http:\/\/qdrant\.invalid\/collections\/[^/]+\/points\/search$/.test(String(url))) return blocked();
	appendFileSync(audit, 'S');
	return Response.json({ result: [], status: 'ok' });
};
