import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const derive = promisify(scrypt);
const sessionKey = '__Host-mythengine';
const ttl = 7 * 24 * 3600;
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const passwordHash = (password, salt) => derive(password, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 });

function signInPage(res, firstUse, error = '', status = 200) {
	const nonce = random();
	res.writeHead(status, {
		'content-type': 'text/html; charset=utf-8',
		'content-security-policy': `default-src 'none'; form-action 'self'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
	});
	// The one-time secret is in the URL fragment so it never enters HTTP request logs.
	res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${firstUse ? 'Set up' : 'Open'} your library · MythEngine</title>
<link rel="icon" href="/icons/mythengine-sigil.svg">
<style nonce="${nonce}">
*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;display:grid;place-items:center;min-height:100svh;padding:26px 18px;background:linear-gradient(180deg,#06111930,#061119c0 78%),url(/journal/haven.webp) 54% center/cover #0a161e;color:#f6eedc;font:16px/1.5 system-ui,sans-serif}
main{width:min(420px,100%);background:#0d1921f5;border:1px solid #9b805d77;border-radius:17px;box-shadow:0 24px 110px #000b;padding:clamp(24px,7vw,40px)}
header{display:flex;align-items:center;gap:11px;font:24px Georgia,serif}header img{width:38px;height:38px}
h1{font:clamp(30px,7vw,37px)/1.1 Georgia,serif;margin:33px 0 10px}p{font-size:14px;color:#aabdc5;margin:0 0 26px}label{display:block;font-size:14px;font-weight:500}input,button{display:block;width:100%;border:1px solid #3c515c;color:inherit;background:#09141b;padding:13px 15px;border-radius:9px;font:inherit;margin-top:7px}button{margin:23px 0 0;color:#1f190f;background:#e7c17b;font-weight:620;border:none;cursor:pointer}button:hover{background:#f0ce93}button:disabled{opacity:.7}input:focus,button:focus-visible{outline:2px solid #74ccc3;outline-offset:3px}p[role=alert]{color:#ffc495;margin:16px 0 0}p[role=alert]:empty{display:none}
</style></head><body><main><header><img src="/icons/mythengine-sigil.svg" alt="">MythEngine</header>
<h1>${firstUse ? 'Your private library' : 'Welcome back'}</h1>
<p>${firstUse ? 'Choose a password of at least 12 characters. Bookmark this page to return to your stories.' : 'Enter your password to open your stories.'}</p>
<form method="post" action="/_session/login">
<input type="hidden" name="invite" id="invite">
<input type="hidden" name="username" id="username" autocomplete="username">
<label>${firstUse ? 'Create a password' : 'Password'}<input type="password" name="password" minlength="12" maxlength="256" autocomplete="${firstUse ? 'new-password' : 'current-password'}" required autofocus></label>
<p role="alert">${error}</p><button type="submit">${firstUse ? 'Set password and enter' : 'Open library'} &nbsp; →</button>
</form></main>
<script nonce="${nonce}">
const invite = document.getElementById('invite');
document.getElementById('username').value = location.hostname.split('.')[0];
if (${firstUse}) {
  const key = location.hash.slice(1);
  if (/^[a-zA-Z0-9_-]{43}$/.test(key)) sessionStorage.setItem('mythengine-invite', key);
  invite.value = sessionStorage.getItem('mythengine-invite') || '';
  if (!invite.value && !document.querySelector('[role=alert]').textContent) {
    document.querySelector('[role=alert]').textContent='Open the invitation link sent by your host to set up this library.';
    document.querySelector('button').disabled = true;
  }
} else sessionStorage.removeItem('mythengine-invite');
history.replaceState(null, '', '/');
</script></body></html>`);
	return true;
}

/** Each hosted origin and server process serves exactly one private account.
 * Gate both the Svelte application and every transport, including assets and event streams. */
export async function createPrivateAccess(env, home = homedir()) {
	if (env.MYTHENGINE_VPS !== '1') return null;
	const origin = new URL(env.ORIGIN);
	if (origin.protocol !== 'https:' || origin.origin !== env.ORIGIN) throw new Error('Provide the public HTTPS origin of this library.');
	const folder = join(home, '.mythengine-access');
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const credentialFile = join(folder, 'password.json');
	const inviteFile = join(folder, 'invite');
	let stored, inviteHash, until;
	try {
		const record = JSON.parse(await readFile(credentialFile, 'utf8'));
		if (typeof record.salt !== 'string' || !/^[0-9a-f]{128}$/.test(record.hash)) throw new Error('Invalid account file');
		stored = record;
		await unlink(inviteFile).catch(() => {});
	} catch (err) {
		if (err.code !== 'ENOENT') throw err;
	}
	if (!stored) {
		let link;
		try { link = new URL((await readFile(inviteFile,'utf8')).trim()); }
		catch (err) { if (err.code !== 'ENOENT') throw err; }
		until = Number(link?.searchParams.get('until'));
		if (!link || link.origin !== origin.origin || !Number.isSafeInteger(until) || until <= Date.now() || !/^#[a-zA-Z0-9_-]{43}$/.test(link.hash)) {
			until = Date.now() + 86400_000;
			link = new URL('/join?until=' + until + '#' + random(), origin);
			await writeFile(inviteFile, link.href + '\n', { mode: 0o600 });
		}
		inviteHash = hash(link.hash.slice(1));
	}

	const sessions = new Map();
	let checking = false;
	let attempts = [];
	return async (req, res) => {
		const route = req.url.split('?')[0];
		const write = !['GET','HEAD'].includes(req.method);
		const respond = (status, message = '') => { res.writeHead(status); res.end(message); return true; };
		const redirect = location => { res.setHeader('Location', location); return respond(303); };
		res.setHeader('Cache-Control', 'private, no-store');
		res.setHeader('X-Content-Type-Options', 'nosniff');
		// Cross-origin referrers remain suppressed. Native same-origin forms must send their Origin.
		res.setHeader('Referrer-Policy', 'same-origin');
		res.setHeader('X-Frame-Options', 'DENY');
		if (route === '/_session/alive' && !write) return respond(204);
		if (req.headers.host !== origin.host) return respond(421);
		if ((write || req.headers.origin) && req.headers.origin !== origin.origin) return respond(403);
		if (!write && ['/journal/haven.webp','/icons/mythengine-sigil.svg'].includes(route)) return false;
		const token = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(sessionKey + '='))?.slice(sessionKey.length + 1);
		const now = Date.now();
		for (const [key, session] of sessions) {
			if (session.expiry <= now) {
				sessions.delete(key);
				for (const stream of session.streams) stream.end();
			}
		}
		const session = token ? sessions.get(hash(token)) : null;
		const setSession = value => res.setHeader('Set-Cookie', `${sessionKey}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${value ? ttl : 0}`);
		if (route === '/_session/logout' && req.method === 'POST') {
			if (session) {
				sessions.delete(hash(token));
				for (const stream of session.streams) stream.end();
			}
			setSession('');
			res.setHeader('Clear-Site-Data', '"cache", "storage"');
			return redirect('/_session/login');
		}
		if (route === '/_session/login' && req.method === 'POST') {
			if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return respond(415);
			let body = '';
			for await (const chunk of req) {
				body += chunk.toString();
				if (body.length > 4096) return respond(413);
			}
			const form = new URLSearchParams(body);
			const password = form.get('password') ?? '';
			const fail = (message, status = 400) => signInPage(res, !stored, message, status);
			if (password.length < 12 || password.length > 256) return fail('Use a password between 12 and 256 characters.');
			if (!stored && (now >= until || !timingSafeEqual(Buffer.from(inviteHash), Buffer.from(hash(form.get('invite') ?? ''))))) {
				return fail('This invitation is invalid or expired. Ask your host for a fresh link.', 403);
			}
			attempts = attempts.filter(time => now - time < 60_000);
			if (checking || attempts.length >= 8) return fail('Too many attempts. Please wait a minute and try again.', 429);
			checking = true;
			try {
				attempts.push(now);
				const salt = stored?.salt ?? random();
				const digest = await passwordHash(password, salt);
				if (stored) {
					if (!timingSafeEqual(Buffer.from(stored.hash, 'hex'), digest)) return fail('That password didn’t match. Try again.', 401);
				} else {
					const record = { salt, hash: digest.toString('hex') };
					const tmp = join(folder, random());
					await writeFile(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
					await rename(tmp, credentialFile);
					stored = record;
					await unlink(inviteFile).catch(() => {});
				}
				attempts = [];
				if (session) {
					sessions.delete(hash(token));
					for (const stream of session.streams) stream.end();
				}
				const id = random();
				sessions.set(hash(id), { expiry: now + ttl * 1000, streams: new Set() });
				setSession(id);
				return redirect('/');
			} finally { checking = false; }
		}
		if (!session) {
			if (req.method === 'GET' && (route === '/' || route === '/_session/login' || route === '/join')) return signInPage(res, !stored);
			if (req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && !route.startsWith('/api/')) return redirect('/_session/login');
			res.setHeader('Content-Type', 'application/json');
			return respond(401, '{"message":"Sign in to your private library."}');
		}
		if (route === '/_session/check') return respond(204);
		if (route === '/_session/login' || route === '/join') return redirect('/');
		if (req.headers.accept?.includes('text/event-stream')) {
			session.streams.add(res);
			res.on('close', () => session.streams.delete(res));
		}
		return false;
	};
}
