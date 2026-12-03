// Workbench login HTML guide and local tile scaffolding endpoint (`/__mosetta_dev__/tiles`).
import fs from 'node:fs';
import path from 'node:path';
import { Errors } from '@mosetta/core';
import { ScaffoldConflictError, ScaffoldNames, ScaffoldWriter, TileScaffold } from '@mosetta/scaffold';
import { DEV_CONTENT_PROFILE, DEV_TILES_PATH, devContentContext } from './devContent';
import { isLoopback } from './devServerTypes';
import type { IDevEnv } from './devServerTypes';
import { noStoreJson } from './devUtils';

const DEV_TILES_MAX_BYTES = 64 * 1024;

const WORKBENCH_LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Mosetta Local Workbench</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0b0f17;
      color: #e2e8f0;
      font: 15px/1.6 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      padding: 1.5rem;
    }
    main {
      max-width: 34rem;
      width: 100%;
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 0.75rem;
      padding: 1.75rem 2rem;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    h1 {
      margin: 0 0 0.75rem;
      font-size: 1.25rem;
      font-weight: 600;
      color: #f8fafc;
    }
    p { margin: 0 0 1rem; color: #cbd5e1; }
    ol { margin: 0; padding-left: 1.25rem; color: #94a3b8; }
    li { margin: 0.45rem 0; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.9em;
      background: #1e293b;
      color: #38bdf8;
      padding: 0.12rem 0.38rem;
      border-radius: 0.3rem;
    }
  </style>
</head>
<body>
  <main>
    <h1>Mosetta Local Workbench</h1>
    <p>Your local dev session is not signed in yet. Open the one-time developer login link printed in your <code>mosetta dev</code> terminal (or stored in <code>.mosetta/content-profile/developer-login.url</code>), or restart with <code>mosetta dev --open</code>.</p>
    <ol>
      <li>Click the developer login link printed in your <code>mosetta dev</code> output.</li>
      <li>Or copy it from <code>.mosetta/content-profile/developer-login.url</code>.</li>
      <li>Or restart the dev server with <code>mosetta dev --open</code> to sign in automatically.</li>
    </ol>
  </main>
</body>
</html>`;

export function renderWorkbenchLoginGuideHtml(): Response {
  return new Response(WORKBENCH_LOGIN_HTML, {
    status: 401,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

interface IParsedTileRequest {
  readonly name: string;
  readonly ui?: boolean;
  readonly settings?: boolean;
  readonly server?: boolean;
  readonly styles?: boolean;
  readonly description?: string;
}

async function parseTileRequestBody(
  request: Request,
): Promise<{ readonly ok: true; readonly data: IParsedTileRequest } | { readonly ok: false; readonly response: Response }> {
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    // fallback: unreadable body returns 400 INVALID_INPUT.
    return { ok: false, response: noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Failed to read request body.' } }) };
  }
  if (new TextEncoder().encode(rawText).byteLength > DEV_TILES_MAX_BYTES) {
    return { ok: false, response: noStoreJson(413, { error: { code: 'TOO_LARGE', message: 'Request payload is too large.' } }) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    // fallback: invalid JSON returns 400 INVALID_INPUT.
    return { ok: false, response: noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Request body must be valid JSON.' } }) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, response: noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Request body must be a JSON object.' } }) };
  }
  const body = parsed as Record<string, unknown>;
  const nameCheck = ScaffoldNames.validateTileName(typeof body.name === 'string' ? body.name : '');
  if (!nameCheck.ok) {
    return { ok: false, response: noStoreJson(400, { error: { code: 'INVALID_INPUT', message: nameCheck.error } }) };
  }
  for (const flag of ['ui', 'settings', 'server', 'styles'] as const) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
      return { ok: false, response: noStoreJson(400, { error: { code: 'INVALID_INPUT', message: `Field "${flag}" must be a boolean.` } }) };
    }
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    return { ok: false, response: noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Field "description" must be a string.' } }) };
  }
  return {
    ok: true,
    data: {
      name: nameCheck.name,
      ui: body.ui as boolean | undefined,
      settings: body.settings as boolean | undefined,
      server: body.server as boolean | undefined,
      styles: body.styles as boolean | undefined,
      description: body.description,
    },
  };
}

function syncTilePackageExport(appRoot: string, tile: IParsedTileRequest): void {
  const pkgPath = path.join(appRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return;
  const reg = TileScaffold.registerPackageExport(fs.readFileSync(pkgPath, 'utf8'), tile);
  if (reg.updated) {
    fs.writeFileSync(pkgPath, reg.text, 'utf8');
  }
}

async function authorizeDevTileRequest(
  request: Request,
  url: URL,
  env: IDevEnv,
): Promise<Response | null> {
  if (request.method !== 'POST') {
    return noStoreJson(405, { error: { code: 'METHOD', message: 'Method not allowed.' } });
  }
  if (!isLoopback(url) || !env.DEV_APP_ROOT || env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) {
    return noStoreJson(403, { error: { code: 'FORBIDDEN', message: 'Local dev tile creation is not available.' } });
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') {
    return noStoreJson(403, { error: { code: 'FORBIDDEN', message: 'Cross-origin request rejected.' } });
  }
  const tilePrincipal = await devContentContext(request, env, false);
  if (!tilePrincipal) {
    return noStoreJson(403, { error: { code: 'FORBIDDEN', message: 'Authenticated local developer session required.' } });
  }
  return null;
}

export async function handleDevTiles(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string },
): Promise<Response | null> {
  const { env, reqPath } = options;
  if (reqPath !== DEV_TILES_PATH) return null;
  const denied = await authorizeDevTileRequest(request, url, env);
  if (denied) return denied;

  const parsed = await parseTileRequestBody(request);
  if (!parsed.ok) return parsed.response;

  let files: Map<string, string>;
  try {
    files = new TileScaffold().generate(parsed.data);
  } catch (error) {
    const cause = Errors.toError(error);
    return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: cause.message || 'Invalid tile options.' } });
  }

  try {
    const appRoot = env.DEV_APP_ROOT!;
    const result = new ScaffoldWriter().write(appRoot, files, { overwrite: false });
    syncTilePackageExport(appRoot, parsed.data);
    return noStoreJson(201, { ok: true, name: parsed.data.name, files: result.created, absolutePaths: result.absolutePaths });
  } catch (error) {
    if (error instanceof ScaffoldConflictError) {
      return noStoreJson(409, { error: { code: 'ALREADY_EXISTS', message: error.message, existing: error.existing } });
    }
    const cause = Errors.toError(error);
    return noStoreJson(500, { error: { code: 'INTERNAL_ERROR', message: cause.message || 'Failed to write tile files.' } });
  }
}
