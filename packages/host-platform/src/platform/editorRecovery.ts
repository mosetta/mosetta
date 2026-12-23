import { CONTENT_COMMAND_PATH } from '@mosetta/content';
import { PALETTE_CAPABILITIES_PATH } from './paletteCapabilitiesHttp';
import { DISTRIBUTIONS_PATH } from './palettesSwitch';

export { RECOVERY_PATH } from '../host/gateKeeper';

// Served before site composition. No tile, asset, service worker or action from the broken
// release is needed. Every write goes through the normal owner or publisher admission.
export function editorRecovery(request: Request, owner: boolean, editorSource?: string | null): Response {
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (!owner) return Response.json({ error: { code: 'OWNER_ONLY' } }, { status: 403, headers });
  if (request.method !== 'GET') return new Response(null, { status: 405, headers });
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Restore Workbench · mosetta</title>
<style nonce="${nonce}">body{font:1rem/1.5 system-ui;max-width:36rem;margin:10vh auto;padding:1rem}
input,button{font:inherit;padding:.45rem}output{display:block;margin:1rem 0}</style>
<main><h1>Restore Workbench</h1>
<p>Choose a trusted editor release from the host catalogue. Leave the version empty to use the latest installed release.</p>
<p>This enables the editor, grants its required capabilities and restores its managed pages. Your other palettes and custom pages stay unchanged.</p>
<form><label>Editor version <input name="version" placeholder="Installed default"></label>
<button>Restore editor</button></form>
<output role="status"></output><a href="/workbench">Open Workbench</a></main>
<script nonce="${nonce}">
const form = document.querySelector('form'), statusLine = document.querySelector('output');
async function call(path, method = 'GET', body) {
  const reply = await fetch(path, { method, headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', cache: 'no-store' });
  const data = await reply.json();
  if (!reply.ok || data.ok === false) throw new DOMException(data.error?.message || data.message || data.error?.code || data.code || 'Request failed');
  return data;
}
async function restore(version) {
  const palette = '@mosetta/editor';
  const query = new URLSearchParams({ palette, version });
  const preferredSource = ${JSON.stringify(editorSource ?? '')};
  if (preferredSource) query.set('source', preferredSource);
  const policy = await call('${PALETTE_CAPABILITIES_PATH}?' + query);
  if (!policy.owner || !policy.actions.length) throw new DOMException('Editor release unavailable');
  if (policy.source) query.set('source', policy.source);
  query.set('version', policy.version);
  const input = { palette, version: policy.version };
  const command = (action, fields = input) => call('${CONTENT_COMMAND_PATH}', 'POST', { action, input: fields });
  const { disabled } = await call('${DISTRIBUTIONS_PATH}');
  if (disabled.includes(palette)) await call('${DISTRIBUTIONS_PATH}', 'PUT', { disabled: disabled.filter(name => name !== palette) });
  await call('${PALETTE_CAPABILITIES_PATH}?' + query, 'PATCH', {
    revision: policy.revision, granted: policy.capabilities.filter(cap => cap.required || cap.granted).map(cap => cap.name)
  });
  await command('managedReleaseApply');
  const { pages } = await command('managedReleaseOffer');
  if (!pages?.entries.length) throw new DOMException('The selected release has no Workbench pages');
  const entries = pages.entries.filter(entry => !entry.nameConflict && !entry.routeConflict).map(({kind, name}) => ({kind, name}));
  if (entries.length) await command('managedReleaseInstall', { ...input, pages: { digest: pages.digest, entries } });
  return 'Editor ' + policy.version + ' enabled. Existing conflicting routes were preserved.';
}
form.onsubmit = async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  statusLine.textContent = 'Restoring…';
  try { statusLine.textContent = await restore(form.elements.version.value.trim()); }
  catch (error) { statusLine.textContent = 'Recovery incomplete. ' + error.message; }
  finally { button.disabled = false; }
};
</script></html>`, { headers: {
    ...headers, 'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  } });
}
