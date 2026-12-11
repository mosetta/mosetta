/**
 * @doc mosetta content
 *
 * `mosetta content push [--site <name>] [--target <name>] [--publish] [--publish-media] [--overwrite] [--dry-run]`
 * `mosetta content pull [--site <name>] [--target <name>] [--overwrite] [--dry-run]`
 *
 * Synchronize local `pages/`, `prefabs/`, and referenced `media/` assets with a remote Mosetta site through its MCP tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  executePullMedia,
  executePushMedia,
  planPullMedia,
  planPushMedia,
  rewriteDocStrings,
} from './contentMediaSync.mjs';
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

/** Parse CLI arguments for `mosetta content <push|pull> [--site <name>] [--target <name>] [--publish] [--publish-media] [--overwrite] [--dry-run]`. */
export function parseContentArgs(args) {
  const positional = [];
  let site;
  let target = 'default';
  let cabinet;
  let api;
  let publish = false;
  let publishMedia = false;
  let overwrite = false;
  let dryRun = false;

  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--publish') {
      publish = true;
    } else if (word === '--publish-media') {
      publishMedia = true;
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
    publishMedia,
    overwrite,
    dryRun,
  };
}

/**
 * @param {string} root
 * @param {Record<string, any>} [options]
 */
export async function contentPush(root, {
  site,
  target = 'default',
  cabinet,
  api,
  publish = false,
  publishMedia = false,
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

  const actionable = [];
  for (const entity of ready) {
    const remote = remoteByKind.get(entity.kind)?.get(entity.name) ?? null;
    if (remote && !overwrite) {
      skipped.push({ kind: entity.kind, name: entity.name, reason: 'exists' });
      continue;
    }
    actionable.push({ entity, remote });
  }

  const mediaPlan = await planPushMedia(
    root,
    actionable.map((entry) => entry.entity),
    { site: conn.site, call, publish, publishMedia, overwrite },
  );

  let replacements = new Map();
  let mediaSummary;
  if (dryRun) {
    mediaSummary = {
      uploaded: mediaPlan.uploads.map((item) => ({
        rel: item.rel,
        sha256: item.file.sha256,
        visibility: item.visibility,
      })),
      reused: mediaPlan.reused.map((item) => ({
        rel: item.rel,
        reference: item.remote?.reference ?? null,
        sha256: item.file.sha256,
        visibility: item.visibility,
      })),
      published: mediaPlan.toPublish.map((item) => ({ rel: item.rel, visibility: item.visibility })),
      privateBlocking: mediaPlan.privateBlocking.map((item) => ({ rel: item.rel, entities: item.entities })),
      conflicts: mediaPlan.conflicts,
      rewrites: mediaPlan.rewrites,
    };
  } else {
    const executed = await executePushMedia(mediaPlan, {
      site: conn.site,
      call,
      fetchImpl,
      log,
    });
    replacements = executed.replacements;
    mediaSummary = {
      uploaded: executed.uploaded,
      reused: executed.reused,
      published: executed.published,
      privateBlocking: [],
      conflicts: [],
      rewrites: mediaPlan.rewrites.map((entry) => ({
        ...entry,
        to: replacements.get(entry.from) ?? entry.to,
      })),
    };
  }

  const created = [];
  const updated = [];
  const published = [];

  for (const { entity, remote } of actionable) {
    const doc = rewriteDocStrings(entity.doc, replacements);

    if (remote) {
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
        page: doc,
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
        children: Array.isArray(doc.children) ? doc.children : [],
        ...(Array.isArray(doc.fields) && doc.fields.length ? { fields: doc.fields } : {}),
      });
    } else {
      made = await call('create_page', {
        site: conn.site,
        scopeId: entity.scopeId,
        name: entity.name,
        pattern: typeof doc.pattern === 'string' ? doc.pattern : '/',
        children: Array.isArray(doc.children) ? doc.children : [],
        preset: false,
        ...(typeof doc.reference === 'string' ? { root: doc.reference } : {}),
        ...(doc.meta && typeof doc.meta === 'object' ? { meta: doc.meta } : {}),
      });
      if (needsFullDraftSave(doc)) {
        await call('save_draft', {
          site: conn.site,
          kind: 'pages',
          name: entity.name,
          target: made.target,
          draftId: made.draftId,
          seq: Number.isInteger(made.seq) ? made.seq : 1,
          page: doc,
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
    media: mediaSummary,
    dryRun,
  };
}

/**
 * @param {string} root
 * @param {Record<string, any>} [options]
 */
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

  const candidates = [];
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
      candidates.push({ kind, name, scopeId, rev: remote.live, entityDir, metaPath, doc });
    }
  }

  const mediaPlan = await planPullMedia(root, candidates, {
    site: conn.site,
    call,
    overwrite,
  });

  let replacements = new Map();
  let mediaSummary;
  if (dryRun) {
    mediaSummary = {
      downloaded: mediaPlan.downloads.map((item) => ({
        rel: item.localRel,
        reference: item.reference,
        sha256: item.remote.sha256,
        published: item.remote.published === true,
        overwritten: item.action === 'overwrite',
      })),
      reused: mediaPlan.reused.map((item) => ({
        rel: item.localRel,
        reference: item.reference,
        sha256: item.remote.sha256,
        published: item.remote.published === true,
      })),
      conflicts: mediaPlan.conflicts,
      rewrites: mediaPlan.rewrites,
    };
  } else {
    const executed = await executePullMedia(mediaPlan, {
      site: conn.site,
      call,
      fetchImpl,
      log,
    });
    replacements = executed.replacements;
    mediaSummary = {
      downloaded: executed.downloaded,
      reused: executed.reused,
      conflicts: [],
      rewrites: mediaPlan.rewrites,
    };
  }

  const pulled = [];
  for (const item of candidates) {
    if (!dryRun) {
      const localDoc = rewriteDocStrings(item.doc, replacements);
      const versionsDir = path.join(item.entityDir, 'versions');
      fs.mkdirSync(versionsDir, { recursive: true });
      fs.writeFileSync(item.metaPath, `${JSON.stringify({
        scopeId: item.scopeId,
        accessVersion: 1,
        live: 1,
        versions: { 1: 'published' },
      }, null, 2)}\n`, 'utf8');
      fs.writeFileSync(path.join(versionsDir, '1.json'), `${JSON.stringify(localDoc, null, 2)}\n`, 'utf8');
    }

    pulled.push({ kind: item.kind, name: item.name, scopeId: item.scopeId, rev: item.rev });
    log(`pulled ${item.kind}/${item.name} (rev ${item.rev})`);
  }

  return {
    site: conn.site,
    pulled,
    skipped,
    media: mediaSummary,
    dryRun,
  };
}

export function contentSummaryLines(sub, summary) {
  const prefix = summary.dryRun ? '[dry-run] ' : '';
  if (sub === 'push') {
    const lines = [
      `${prefix}content push -> site "${summary.site}": ${summary.created.length} created, ${summary.updated.length} updated, ${summary.published.length} published, ${summary.skipped.length} skipped`,
    ];
    const media = summary.media;
    if (media && (media.uploaded.length || media.reused.length || media.conflicts.length || media.privateBlocking.length)) {
      lines.push(
        `${prefix}media: ${media.uploaded.length} uploaded, ${media.reused.length} reused (deduplicated), ${media.published.length} published, ${media.conflicts.length} conflicts`,
      );
      for (const rw of media.rewrites ?? []) {
        lines.push(`  rewrite (${rw.entities.join(', ')}): ${rw.from} -> ${rw.to} [${rw.visibility}]`);
      }
      for (const blocked of media.privateBlocking ?? []) {
        lines.push(`  [blocked] media/${blocked.rel} is private — pass --publish-media to publish it`);
      }
      for (const conflict of media.conflicts ?? []) {
        lines.push(`  [conflict] media/${conflict.rel} differs from remote ${conflict.remoteReference} — pass --overwrite to upload new version`);
      }
    }
    return lines;
  }
  const lines = [
    `${prefix}content pull <- site "${summary.site}": ${summary.pulled.length} pulled, ${summary.skipped.length} skipped`,
  ];
  const media = summary.media;
  if (media && (media.downloaded.length || media.reused.length || media.conflicts.length)) {
    lines.push(
      `${prefix}media: ${media.downloaded.length} downloaded, ${media.reused.length} reused (deduplicated), ${media.conflicts.length} conflicts`,
    );
    for (const rw of media.rewrites ?? []) {
      lines.push(`  rewrite (${rw.entities.join(', ')}): ${rw.from} -> ${rw.to} [${rw.visibility}]`);
    }
    for (const conflict of media.conflicts ?? []) {
      lines.push(`  [conflict] ${conflict.localRel} differs from remote ${conflict.reference} — pass --overwrite to replace`);
    }
  }
  return lines;
}
