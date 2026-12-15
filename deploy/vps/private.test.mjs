import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { createPrivateAccess } from '../../scripts/private-access.mjs';

function fixture(t) {
	const base = realpathSync(tmpdir());
	const folder = mkdtempSync(join(base, 'journal-host-'));
	t.after(() => {
		assert.equal(dirname(realpathSync(folder)), base);
		assert.ok(basename(folder).startsWith('journal-host-'));
		rmSync(folder, { recursive: true });
	});
	return folder;
}

test('private login requires a fresh invitation, persists only a hash, and ends the session on logout', async t => {
	const dir = fixture(t);
	const link = new URL('https://reader.books.example');
	const env = () => ({ ORIGIN: link.origin, MYTHENGINE_VPS: '1' });
	const mounted = await createPrivateAccess(env(),dir);
	assert.ok(mounted);
	const savedInvite = new URL(readFileSync(join(dir, '.mythengine-access', 'invite'), 'utf8').trim());
	link.hash = savedInvite.hash;
	let gate = await createPrivateAccess(env(),dir);
	const request = async (url, form, cookie, origin = link.origin) => {
		const req = Readable.from(form ? [new URLSearchParams(form).toString()] : []);
		Object.assign(req,{ url, method: form ? 'POST' : 'GET', headers: { host: link.host, cookie, origin, 'content-type':'application/x-www-form-urlencoded' } });
		const headers = {};
		const res = Object.assign(new EventEmitter(),{
			setHeader: (key,value) => headers[key.toLowerCase()] = value,
			writeHead: status => { res.status = status; }, end: () => {},
		});
		const served = await gate(req,res);
		return { status: res.status, headers, served };
	};
	const password = 'a temporary test only';
	const login = '/_session/login';
	assert.equal((await request('/api/assets/probe')).status,401);
	assert.equal((await request(login,{password})).status,403);
	const form = { password, invite: link.hash.slice(1) };
	assert.equal((await request(login,form,undefined,'https://elsewhere.example')).status,403);
	const setup = await request(login,form);
	assert.equal(setup.status,303);
	assert.match(setup.headers['set-cookie'], /Secure; HttpOnly; SameSite=Strict/);
	const cookie = setup.headers['set-cookie'].split(';')[0];
	assert.equal((await request('/api/health',undefined,cookie)).served,false);
	assert.ok(!readFileSync(join(dir,'.mythengine-access','password.json'),'utf8').includes(password));
	assert.equal((await request('/_session/logout',{},cookie)).status,303);
	assert.equal((await request('/_session/check',undefined,cookie)).status,401);
	gate = await createPrivateAccess(env(),dir);
	assert.equal((await request(login,{...form,password:'a different test password'})).status,401);
	assert.equal((await request(login,{password})).status,303);
	const second = await createPrivateAccess({ ...env(), ORIGIN: 'https://guest.books.example' },fixture(t));
	assert.ok(second);
});
