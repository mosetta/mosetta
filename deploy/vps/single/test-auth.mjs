#!/usr/bin/env node
// Run only on a disposable container after setup (HTTP on port 80 behind the HTTPS ingress).
// Supply OWNER_EMAIL and OWNER_PASSWORD in the environment. This adds one Viewer to the cabinet.
// node deploy/vps/single/test-auth.mjs <container> <domain>
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';

const [, , container = '', domain = ''] = process.argv;
const { OWNER_EMAIL: email, OWNER_PASSWORD: password } = process.env;
assert.match(container, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
assert.match(domain, /^[a-z0-9.-]+$/);
assert.ok(email && password, 'Missing owner credentials');
const auth = 'https://auth.' + domain;
const platform = 'https://platform.' + domain;
const published = spawnSync('docker', ['port', container, '80/tcp'], { encoding: 'utf8' });
const port = Number(/:(\d+)\s*$/m.exec(published.stdout)?.[1]);
assert.ok(published.status === 0 && port, 'Expected a local published port 80');

function browser() {
  const cookies = new Map();
  return async function visit(address, options = {}) {
    const { origin, hostname, pathname, search, protocol } = new URL(address);
    assert.ok(protocol === 'https:' && (origin === platform || origin === auth || hostname.startsWith('cabinet.')));
    const jar = cookies.get(origin) ?? new Map();
    const headers = { host: hostname, origin, 'sec-fetch-site': 'same-origin', accept: 'text/html' };
    if (jar.size) headers.cookie = [...jar.entries()].map(([key, value]) => key + '=' + value).join('; ');
    let body;
    if (options.form) {
      body = new URLSearchParams(options.form).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    if (options.json) {
      body = JSON.stringify(options.json);
      headers['content-type'] = 'application/json';
    }
    if (body) headers['content-length'] = String(Buffer.byteLength(body));
    const method = body ? 'POST' : 'GET';
    const route = method + ' ' + hostname + pathname;
    const response = await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path: pathname + search, headers, method,
        signal: AbortSignal.timeout(60000),
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    let text = '';
    response.setEncoding('utf8');
    for await (const chunk of response) text += chunk;
    // Never print capability URLs, forms, cookies or response bodies on failure.
    assert.equal(response.statusCode, options.status ?? 200, route + ' returned HTTP ' + response.statusCode);
    for (const header of response.headers['set-cookie'] ?? []) {
      const [pair] = header.split(';');
      const [key, value] = pair.split('=');
      if (!key.startsWith('__Host-mosetta-')) continue;
      assert.ok(/;\s*HttpOnly/i.test(header) && /;\s*Secure/i.test(header), route + ' issued an unsafe cookie');
      if (value) jar.set(key, value);
      else jar.delete(key);
    }
    cookies.set(origin, jar);
    return {
      text,
      target: new URL(response.headers.location || '/', origin).origin,
      json() {
        assert.ok(response.headers['content-type']?.includes('application/json'), route + ' expected JSON');
        try { return JSON.parse(text); } catch { assert.fail(route + ' returned malformed JSON'); }
      },
      redirect(expected, path) {
        const next = new URL(response.headers.location || '/', origin);
        assert.ok(next.origin === expected && next.pathname === path, route + ' unexpected redirect to ' + next.hostname + next.pathname);
        return next.href;
      },
    };
  };
}

async function login(visit, credentials) {
  const start = await visit(auth + '/start');
  assert.ok(start.text.includes('action="/login"'), 'Local login not available');
  const signed = await visit(auth + '/login', { form: { ...credentials, return: '/account' }, status: 303 });
  const account = await visit(signed.redirect(auth, '/account'));
  assert.ok(account.text.includes('Signed in as'), 'Missing account');
}

async function connect(visit, origin) {
  const started = await visit(origin + '/__mosetta__/identity/start?return=%2Fworkbench', { status: 302 });
  const approved = await visit(started.redirect(auth, '/authorize'), { status: 302 });
  const callback = await visit(approved.redirect(origin, '/__mosetta__/identity/callback'), { status: 302 });
  callback.redirect(origin, '/workbench');
  const state = (await visit(origin + '/__mosetta__/project')).json();
  assert.ok(state.signedIn?.id && state.editor, 'Expected authenticated project membership');
  return state;
}

const owner = browser();
await login(owner, { email, password });
const session = await connect(owner, platform);
assert.ok(session.may.some((one) => one.permission === '*' && one.scopeId === '*'), 'Expected owner access');
console.log('Owner password, browser authorization, cabinet session and permissions OK');

const invitations = platform + '/__mosetta__/invitations';
const { revision } = (await owner(invitations)).json();
const issue = (await owner(invitations, { json: { do: 'create', revision, roleIds: ['viewer'] } })).json();
const invite = new URL(issue.url);
assert.ok(invite.origin === auth && invite.pathname === '/invite' && invite.searchParams.has('secret'));
const viewer = browser();
const captured = await viewer(invite, { status: 303 });
const join = captured.redirect(auth, '/invite');
const signup = await viewer(join);
assert.ok(signup.text.includes('autocomplete="new-password"') && !signup.text.includes(invite.searchParams.get('secret')));
const invited = { email: 'viewer-' + randomUUID() + '@example.test', password: randomBytes(24).toString('hex') };
const registered = await viewer(join, { status: 303, form: invited });
const confirmation = await viewer(registered.redirect(auth, '/invite'));
assert.ok(confirmation.text.includes('Viewer'), 'Invitation role was not offered');
const form = Object.fromEntries([...confirmation.text.matchAll(/name="(\w+)" value="([^"]+)"/g)].map(([, key, value]) => [key, value]));
assert.ok(form.id === issue.id && form.receiverId !== session.signedIn.id);
const accepted = await viewer(join, { form });
assert.ok(accepted.text.includes('Invitation accepted'));
const access = await connect(viewer, platform);
assert.ok(access.signedIn.id === form.receiverId && access.signedIn.login === invited.email);
assert.ok(access.may.length === 1 && access.may[0].permission === 'content.read' && access.may[0].scopeId === 'common');
await viewer(invitations, { status: 403 });
console.log('Invitation, registration, explicit acceptance and Viewer access boundary OK');

const replacement = randomBytes(24).toString('hex');
const reset = spawnSync('docker', ['exec', '-i', container, 'mosetta-vps', 'reset-password', invited.email], {
  input: replacement + '\n', timeout: 30000, stdio: ['pipe', 'ignore', 'ignore'],
});
assert.equal(reset.status, 0, 'Password reset CLI failed');
(await viewer(auth + '/account', { status: 303 })).redirect(auth, '/start');
await viewer(auth + '/login', { status: 401, form: invited });
const renewed = browser();
await login(renewed, { email: invited.email, password: replacement });
assert.equal((await connect(renewed, platform)).signedIn.id, form.receiverId);
await owner(auth + '/account');
console.log('Password reset, family revocation, old password rejection and fresh login OK');

const cabinet = await owner(platform + '/');
assert.ok(cabinet.text.includes('<html'), 'Cabinet HTML missing');
const moved = await owner(platform + '/workbench', { status: 308 });
const workbench = moved.redirect(moved.target, '/workbench');
assert.ok(moved.target.startsWith('https://platform.'));
await connect(owner, moved.target);
const rendered = await owner(workbench);
assert.ok(rendered.text.includes('<html') && /workbench/i.test(rendered.text), 'Workbench HTML missing');
console.log('Cabinet and Workbench HTML OK');
