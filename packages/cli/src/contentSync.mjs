/**
 * @doc mosetta content
 *
 * `mosetta content push [--site <name>] [--target <name>] [--publish] [--overwrite] [--dry-run]`
 * `mosetta content pull [--site <name>] [--target <name>] [--overwrite] [--dry-run]`
 *
 * Synchronize local `pages/` and `prefabs/` with a remote Mosetta site through its MCP tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import { callMcpTool, configDir, installationOf, publishTargetOf, tokenFor } from './login.mjs';
import { apiOfCabinet } from './mcp.mjs';
import { silentLog } from './log.mjs';

const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const KINDS = ['prefabs', 'pages'];

function metaFileOf(kind) {
  return kind === 'prefabs' ? 'prefab.json' : 'page.json';
}

function readLocalEntities(root) {
  const ready = [];
  const skipped = [];

  for (const kind of KINDS) {
    const kindDir = path.join(root, kind);
    if (!fs.existsSync(kindDir)) continue;
    const entries = fs.readdirSync(kindDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const name = entry.name;
      const metaPath = path.join(kindDir, name, metaFileOf(kind));
      if (!fs.existsSync(metaPath)) continue;

      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta?.locked === true) {
        skipped.push({ kind, name, reason: 'locked' });
        continue;
      }
      if (meta?.live === undefined || meta?.live === null) {
        skipped.push({ kind, name, reason: 'no-live' });
        continue;
      }
      if (!ENTITY_NAME_RE.test(name)) {
        throw new Error(`content: invalid ${kind} name "${name}" — must match ${ENTITY_NAME_RE.source}`);
      }

      const versionPath = path.join(kindDir, name, 'versions', `${meta.live}.json`);
      if (!fs.existsSync(versionPath)) {
        throw new Error(`content: ${kind}/${name} declares live revision ${meta.live}, but ${versionPath} is missing`);
      }
      const doc = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
      ready.push({
        kind,
        name,
        scopeId: typeof meta.scopeId === 'string' && meta.scopeId ? meta.scopeId : 'common',
        live: meta.live,
        meta,
        doc,
      });
    }
  }

  return { ready, skipped };
}

async function resolveConnection(root, { site, target = 'default', cabinet, api, token, fetchImpl, env, dir }) {
  const where = publishTargetOf(root, target, { cabinet, defaultToCloud: true });
  const resolvedCabinet = installationOf(cabinet ?? where.cabinet);
  const resolvedApi = (api ?? where.api ?? apiOfCabinet(resolvedCabinet)).replace(/\/+$/, '');
  const resolvedSite = site ?? where.project ?? where.site ?? null;
  if (!resolvedSite) {
    throw new Error(`content: no project specified — pass --site <name> or run mosetta link to set targets.${target}.project in .mosetta/publish.json`);
  }
  let bearer = token ?? null;
  if (!bearer) {
    const held = await tokenFor(resolvedCabinet, {
      env,
      dir: dir ?? configDir(env),
      fetchImpl,
      destination: installationOf(resolvedApi),
    });
    bearer = held?.token ?? null;
  }
  if (!bearer) {
    throw new Error(`content: not signed in to ${resolvedCabinet} — run: mosetta login${cabinet ? ` --cabinet ${cabinet}` : target === 'default' ? '' : ` --target ${target}`}`);
  }
  return { cabinet: resolvedCabinet, api: resolvedApi, site: resolvedSite, token: bearer };
}

function needsFullDraftSave(doc) {
  return doc.settings !== undefined || doc.fallback !== undefined || doc.ssr === false;
}

/** Parse CLI arguments for `mosetta content <push|pull> [--site <name>] [--target <name>] [--publish] [--overwrite] [--dry-run]`. */
export function parseContentArgs(args) {
  const positional = [];
  let site;
  let target = 'default';
  let cabinet;
  let api;
  let publish = false;
  let overwrite = false;
  let dryRun = false;

  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--publish') {
      publish = true;
    } else if (word === '--overwrite') {
      overwrite = true;
    } else if (word === '--dry-run') {
      dryRun = true;
    } else if (word === '--site') {
      site = args[i + 1];
      i += 1;
    } else if (word === '--target') {
      target = args[i + 1];
      i += 1;
    } else if (word === '--cabinet') {
      cabinet = args[i + 1];
      i += 1;
    } else if (word === '--api') {
      api = args[i + 1];
      i += 1;
    } else if (word === '--root') {
      i += 1;
    } else if (!word.startsWith('-')) {
      positional.push(word);
    }
  }

  return {
    sub: positional[0] ?? null,
    site,
    target,
    cabinet,
    api,
    publish,
    overwrite,
    dryRun,
  };
}

export async function contentPush(root, {
  site,
  target = 'default',
  cabinet,
  api,
  publish = false,
  overwrite = false,
  dryRun = false,
  token,
  fetchImpl = fetch,
  env = process.env,
  dir,
  log = silentLog,
} = {}) {
  const { ready, skipped } = readLocalEntities(root);
  const conn = await resolveConnection(root, { site, target, cabinet, api, token, fetchImpl, env, dir });
  const call = (name, args) => callMcpTool({ api: conn.api, token: conn.token, name, args, fetchImpl });

  const remoteByKind = new Map();
  for (const kind of KINDS) {
    if (!ready.some((item) => item.kind === kind)) continue;
    const listed = await call('list_pages', { site: conn.site, kind });
    const byName = new Map();
    if (Array.isArray(listed)) {
      for (const item of listed) {
        if (typeof item?.name === 'string') byName.set(item.name, item);
      }
    }
    remoteByKind.set(kind, byName);
  }

  const created = [];
  const updated = [];
  const published = [];

  for (const entity of ready) {
    const remote = remoteByKind.get(entity.kind)?.get(entity.name) ?? null;

    if (remote) {
      if (!overwrite) {
        skipped.push({ kind: entity.kind, name: entity.name, reason: 'exists' });
        continue;
      }
      if (dryRun) {
        updated.push({ kind: entity.kind, name: entity.name });
        if (publish) published.push({ kind: entity.kind, name: entity.name });
        continue;
      }

      const opened = await call('create_draft', {
        site: conn.site,
        kind: entity.kind,
        name: entity.name,
        target: remote.target,
      });
      let seq = opened?.seq;
      if (!Number.isInteger(seq)) {
        const draftInfo = await call('read_page', {
          site: conn.site,
          kind: entity.kind,
          name: entity.name,
          draftId: opened.draftId,
          format: 'outline',
        });
        seq = Number.isInteger(draftInfo?.seq) ? draftInfo.seq : 1;
      }
      const saved = await call('save_draft', {
        site: conn.site,
        kind: entity.kind,
        name: entity.name,
        target: opened.target ?? remote.target,
        draftId: opened.draftId,
        seq,
        page: entity.doc,
      });
      const entryTarget = saved?.target ?? opened.target ?? remote.target;
      updated.push({ kind: entity.kind, name: entity.name, draftId: opened.draftId });
      log(`updated ${entity.kind}/${entity.name} (draft ${opened.draftId})`);

      if (publish) {
        const pub = await call('publish_page', {
          site: conn.site,
          kind: entity.kind,
          name: entity.name,
          target: entryTarget,
          draftId: opened.draftId,
        });
        published.push({ kind: entity.kind, name: entity.name, live: pub?.live ?? null });
        log(`published ${entity.kind}/${entity.name} (live rev ${pub?.live ?? '?'})`);
      }
      continue;
    }

    if (dryRun) {
      created.push({ kind: entity.kind, name: entity.name });
      if (publish) published.push({ kind: entity.kind, name: entity.name });
      continue;
    }

    let made;
    if (entity.kind === 'prefabs') {
      made = await call('create_prefab', {
        site: conn.site,
        scopeId: entity.scopeId,
        name: entity.name,
        children: Array.isArray(entity.doc.children) ? entity.doc.children : [],
        ...(Array.isArray(entity.doc.fields) && entity.doc.fields.length ? { fields: entity.doc.fields } : {}),
      });
    } else {
      made = await call('create_page', {
        site: conn.site,
        scopeId: entity.scopeId,
        name: entity.name,
        pattern: typeof entity.doc.pattern === 'string' ? entity.doc.pattern : '/',
        children: Array.isArray(entity.doc.children) ? entity.doc.children : [],
        preset: false,
        ...(typeof entity.doc.reference === 'string' ? { root: entity.doc.reference } : {}),
        ...(entity.doc.meta && typeof entity.doc.meta === 'object' ? { meta: entity.doc.meta } : {}),
      });
      if (needsFullDraftSave(entity.doc)) {
        await call('save_draft', {
          site: conn.site,
          kind: 'pages',
          name: entity.name,
          target: made.target,
          draftId: made.draftId,
          seq: Number.isInteger(made.seq) ? made.seq : 1,
          page: entity.doc,
        });
      }
    }

    created.push({ kind: entity.kind, name: entity.name, draftId: made.draftId });
    log(`created ${entity.kind}/${entity.name} (draft ${made.draftId})`);

    if (publish) {
      const pub = await call('publish_page', {
        site: conn.site,
        kind: entity.kind,
        name: entity.name,
        target: made.target,
        draftId: made.draftId,
      });
      published.push({ kind: entity.kind, name: entity.name, live: pub?.live ?? null });
      log(`published ${entity.kind}/${entity.name} (live rev ${pub?.live ?? '?'})`);
    }
  }

  return {
    site: conn.site,
    created,
    updated,
    published,
    skipped,
    dryRun,
  };
}

export async function contentPull(root, {
  site,
  target = 'default',
  cabinet,
  api,
  overwrite = false,
  dryRun = false,
  token,
  fetchImpl = fetch,
  env = process.env,
  dir,
  log = silentLog,
} = {}) {
  const conn = await resolveConnection(root, { site, target, cabinet, api, token, fetchImpl, env, dir });
  const call = (name, args) => callMcpTool({ api: conn.api, token: conn.token, name, args, fetchImpl });

  const pulled = [];
  const skipped = [];

  for (const kind of KINDS) {
    const listed = await call('list_pages', { site: conn.site, kind });
    if (!Array.isArray(listed)) continue;

    for (const remote of listed) {
      const name = remote?.name;
      if (typeof name !== 'string' || !ENTITY_NAME_RE.test(name)) continue;

      if (remote.locked === true) {
        skipped.push({ kind, name, reason: 'locked' });
        continue;
      }
      if (remote.live === undefined || remote.live === null) {
        skipped.push({ kind, name, reason: 'no-live' });
        continue;
      }

      const entityDir = path.join(root, kind, name);
      const metaPath = path.join(entityDir, metaFileOf(kind));
      if (fs.existsSync(metaPath) && !overwrite) {
        skipped.push({ kind, name, reason: 'exists' });
        continue;
      }

      const scopeId = typeof remote.scopeId === 'string' && remote.scopeId ? remote.scopeId : 'common';

      if (!dryRun) {
        const readResult = await call('read_page', {
          site: conn.site,
          kind,
          name,
          format: 'full',
        });
        const doc = readResult?.page ?? readResult?.document;
        if (!doc || typeof doc !== 'object') {
          throw new Error(`content pull: read_page returned no document for ${kind}/${name}`);
        }
        const versionsDir = path.join(entityDir, 'versions');
        fs.mkdirSync(versionsDir, { recursive: true });
        fs.writeFileSync(metaPath, `${JSON.stringify({
          scopeId,
          accessVersion: 1,
          live: 1,
          versions: { 1: 'published' },
        }, null, 2)}\n`, 'utf8');
        fs.writeFileSync(path.join(versionsDir, '1.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      }

      pulled.push({ kind, name, scopeId, rev: remote.live });
      log(`pulled ${kind}/${name} (rev ${remote.live})`);
    }
  }

  return {
    site: conn.site,
    pulled,
    skipped,
    dryRun,
  };
}

export function contentSummaryLines(sub, summary) {
  const prefix = summary.dryRun ? '[dry-run] ' : '';
  if (sub === 'push') {
    return [
      `${prefix}content push -> site "${summary.site}": ${summary.created.length} created, ${summary.updated.length} updated, ${summary.published.length} published, ${summary.skipped.length} skipped`,
    ];
  }
  return [
    `${prefix}content pull <- site "${summary.site}": ${summary.pulled.length} pulled, ${summary.skipped.length} skipped`,
  ];
}
