// Loaded only in the lifecycle harness's Node children, after PG migration.
import { appendFileSync } from 'node:fs';
import { Socket } from 'node:net';

const audit = process.env.LIFECYCLE_WIKI_AUDIT;
function blocked() {
	appendFileSync(audit, 'X');
	throw Error('Child network access disabled during lifecycle replay');
}
Socket.prototype.connect = blocked;
globalThis.fetch = blocked;
