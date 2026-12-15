import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { DreaminaConnection } from '$lib/contracts/dreamina';

export type Data = Record<string, unknown>;
export type RunCli = (args: string[], timeout?: number) => Promise<Data>;
export const asObject = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
export const textValue = (value: unknown) => typeof value === 'string' ? value : '';
export const asList = (value: unknown) => Array.isArray(value) ? value.map(asObject) : [];

export class DreaminaError extends Error {
	constructor(message: string, readonly code = 0) { super(message); }
}

/** URLs are displayed to the account owner. Only Dreamina links can leave this adapter. */
export function dreaminaUrl(input: unknown) {
	try {
		const url = new URL(String(input));
		if (url.protocol === 'https:' && url.hostname === 'dreamina.capcut.com' && !url.port && !url.username && !url.password) return url.href;
	} catch { /* invalid link */ }
	return undefined;
}

async function binaryPath() {
	const executable = process.platform === 'win32' ? 'dreamina-canvas.exe' : 'dreamina-canvas';
	const installed = process.platform === 'win32' ? join(homedir(), 'bin', executable) : '/usr/local/bin/dreamina-canvas';
	try { await access(installed); return installed; } catch { return executable; }
}

export const runDreamina: RunCli = async (args, timeout = 30000) => {
	const binary = await binaryPath();
	return new Promise((resolve, reject) => {
		// Never return the child error (it includes argv), raw stderr, credentials or confirmation tokens.
		execFile(binary, [...args, '--non-interactive', '--format', 'json'],
			{ windowsHide: true, timeout, maxBuffer: 2_000_000, encoding: 'utf8', shell: false },
			(err, stdout, stderr) => {
				if (err?.code === 'ENOENT') return reject(new DreaminaError('Install the Dreamina Canvas CLI on this server to connect.', -1));
				let response: Data = {};
				for (const value of [stdout, stderr]) {
					try {
						const json = asObject(JSON.parse(value.trim()));
						if (json.schemaVersion === '2') { response = json; break; }
					} catch { /* vendor diagnostics may accompany an envelope on the other stream */ }
				}
				if (response.ok === true && !err) return resolve(asObject(response.data));
				const code = Number(asObject(response.error).code) || 0;
				const message = code === 3 || err?.code === 11 ? 'Connect your personal Dreamina account first.'
					: code === 40014 ? 'This sign-in link has expired. Start a new connection.'
					: err?.code === 10 ? 'Dreamina needs a new price approval. Review the latest quote.'
					: err?.code === 13 ? 'Dreamina declined this request. Check your account permissions.'
					: 'Dreamina could not confirm this request. Please check your connection and account.';
				reject(new DreaminaError(message, code === 3 || err?.code === 11 ? 3 : code));
			});
	});
};

export async function personalSpace(run: RunCli = runDreamina) {
	const space = await run(['space', 'current']);
	const owner = textValue(space.userId);
	if (space.kind !== 'personal' || !owner) throw new DreaminaError('Select your personal space in Dreamina before continuing. Team credits cannot be used here.');
	return { name: textValue(space.displayName).slice(0, 80), digest: createHash('sha256').update(owner).digest('hex') };
}

/** One process and CLI home per private library. Keep the device secret only in the waiting process.
 * Browser refreshes observe this waiter and never start another authorization request. */
export class DreaminaSession {
	private waiting?: { link: string };
	private failure?: string;
	private starting?: Promise<DreaminaConnection>;
	constructor(private run: RunCli = runDreamina) {}

	async status(): Promise<DreaminaConnection> {
		if (this.waiting) return { state: 'pending', link: this.waiting.link };
		try {
			const auth = await this.run(['auth', 'status']);
			if (auth.loggedIn !== true) return { state: 'disconnected', message: this.failure };
			const account = await personalSpace(this.run);
			return { state: 'connected', name: account.name };
		} catch (err) {
			if (err instanceof DreaminaError) return {
				state: err.code === 3 ? 'disconnected' : err.code === -1 ? 'unavailable' : 'blocked', message: err.message,
			};
			throw err;
		}
	}

	async login() {
		if (!this.starting) this.starting = this.begin().finally(() => { this.starting = undefined; });
		return this.starting;
	}

	private async begin(): Promise<DreaminaConnection> {
		const current = await this.status();
		if (current.state !== 'disconnected') return current;
		this.failure = undefined;
		const start = await this.run(['auth', 'login', '--no-browser']);
		if (start.status === 'reused' || start.status === 'logged_in') return this.status();
		const challenge = asObject(start.challenge);
		const link = dreaminaUrl(challenge.verificationUriComplete);
		const code = textValue(challenge.deviceCode);
		if (start.status !== 'authorization_required' || !link || !code) throw new DreaminaError('Dreamina did not return a sign-in link. Please retry.');
		this.waiting = { link };
		void this.run(['auth', 'wait', '--device-code', code, '--timeout', '5m'], 305000)
			.then(result => { if (result.status !== 'logged_in' && result.status !== 'reused') this.failure = 'Connection was not completed.'; })
			.catch(() => { this.failure = 'Connection was not completed. You can start again.'; })
			.finally(() => { this.waiting = undefined; });
		return { state: 'pending', link };
	}

	async command(name: string, input: unknown) {
		if (name === 'settings.dreamina.disconnect') {
			z.object({ confirm: z.literal(true) }).strict().parse(input);
			if (this.waiting || this.starting) throw new DreaminaError('Finish signing in first.');
			await this.run(['auth', 'logout']);
			this.failure = undefined;
			return this.status();
		}
		z.object({}).strict().parse(input);
		return name === 'settings.dreamina.login' ? this.login() : this.status();
	}
}

export const dreaminaSession = new DreaminaSession();

export async function downloadIllustration(project: string, resource: string, run: RunCli = runDreamina) {
	const folder = await mkdtemp(join(tmpdir(), 'mythengine-picture-'));
	const file = join(folder, 'scene');
	try {
		await run(['resource', 'download', resource, '--project-id', project, '--output', file], 90000);
		if ((await stat(file)).size > 10_000_000) throw new DreaminaError('This illustration exceeds the 10 MB image limit. Open it on Dreamina.');
		return await readFile(file);
	} finally {
		await unlink(file).catch(() => {});
		await rmdir(folder).catch(() => {});
	}
}
