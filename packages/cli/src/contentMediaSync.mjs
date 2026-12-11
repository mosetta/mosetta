/**
 * @doc mosetta content media sync
 *
 * Bidirectional local `media/` synchronization helpers for `mosetta content push` and `mosetta content pull`:
 * - Scans local `/media/<rel>` and canonical `/__mosetta__/media/resource/<id>/<inc>` references in pages/prefabs
 * - Deduplicates uploads and downloads by SHA-256 content digest
 * - Enforces fail-closed name/hash conflict detection unless `--overwrite` is explicitly passed
 * - Never makes private media assets public silently (requires explicit `--publish-media`)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CANONICAL_MEDIA_PREFIX = '/__mosetta__/media/resource/';
const CANONICAL_MEDIA_RE = /^\/__mosetta__\/media\/resource\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
const LOCAL_MEDIA_PREFIX_RE = /^(?:\/|\.\/)?media\/(.+)$/;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function mediaMimeOf(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? null;
}

export function mediaExtOf(type, fallbackName = '') {
  if (typeof type === 'string' && EXT_BY_MIME[type.toLowerCase()]) {
    return EXT_BY_MIME[type.toLowerCase()];
  }
  const fromName = path.extname(fallbackName).toLowerCase();
  return MIME_BY_EXT[fromName] ? fromName : '.bin';
}

/** Parses a local `/media/<rel>`, `./media/<rel>`, or `media/<rel>` string into a safe relative path, or null. */
export function parseLocalMediaRef(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = LOCAL_MEDIA_PREFIX_RE.exec(trimmed);
  if (!match) return null;
  const rel = match[1].replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.includes('..') || rel.includes('\0')) return null;
  const normalized = path.posix.normalize(rel);
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) return null;
  return normalized;
}

/** Parses a canonical `/__mosetta__/media/resource/<id>/<inc>` string, or null. */
export function parseCanonicalMediaRef(value) {
  if (typeof value !== 'string') return null;
  const match = CANONICAL_MEDIA_RE.exec(value);
  if (!match) return null;
  return { reference: value, resourceId: match[1], incarnation: match[2] };
}

function walkStrings(value, visit, depth = 0) {
  if (depth > 128 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    visit(value);
  } else if (Array.isArray(value)) {
    for (const child of value) walkStrings(child, visit, depth + 1);
  } else if (typeof value === 'object') {
    for (const child of Object.values(value)) walkStrings(child, visit, depth + 1);
  }
}

/** Deep-clones a JSON document replacing any string key present in `replacements`. */
export function rewriteDocStrings(doc, replacements) {
  if (!replacements || replacements.size === 0) return doc;
  const transform = (value, depth = 0) => {
    if (depth > 128 || value === null || value === undefined) return value;
    if (typeof value === 'string') return replacements.get(value) ?? value;
    if (Array.isArray(value)) return value.map((item) => transform(item, depth + 1));
    if (typeof value === 'object') {
      const next = {};
      for (const [key, child] of Object.entries(value)) {
        next[key] = transform(child, depth + 1);
      }
      return next;
    }
    return value;
  };
  return transform(doc, 0);
}

/** Collects all local media references (`{ raw, rel }`) across a list of `{ kind, name, scopeId, doc }` entities. */
export function collectLocalMediaRefs(entities) {
  const byRel = new Map();
  for (const entity of entities) {
    walkStrings(entity.doc, (str) => {
      const rel = parseLocalMediaRef(str);
      if (!rel) return;
      let entry = byRel.get(rel);
      if (!entry) {
        entry = { rel, rawRefs: new Set(), entities: [], scopeId: entity.scopeId };
        byRel.set(rel, entry);
      }
      entry.rawRefs.add(str);
      const label = `${entity.kind}/${entity.name}`;
      if (!entry.entities.includes(label)) entry.entities.push(label);
      if (entity.scopeId === 'common') entry.scopeId = 'common';
    });
  }
  return [...byRel.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Collects all canonical media references across a list of `{ kind, name, doc }` entities. */
export function collectCanonicalMediaRefs(entities) {
  const byRef = new Map();
  for (const entity of entities) {
    walkStrings(entity.doc, (str) => {
      const parsed = parseCanonicalMediaRef(str);
      if (!parsed) return;
      let entry = byRef.get(parsed.reference);
      if (!entry) {
        entry = { ...parsed, entities: [] };
        byRef.set(parsed.reference, entry);
      }
      const label = `${entity.kind}/${entity.name}`;
      if (!entry.entities.includes(label)) entry.entities.push(label);
    });
  }
  return [...byRef.values()].sort((a, b) => a.reference.localeCompare(b.reference));
}

function validateLocalMediaFile(root, rel) {
  const mediaRoot = path.resolve(root, 'media');
  const absPath = path.resolve(mediaRoot, rel);
  if (!absPath.startsWith(`${mediaRoot}${path.sep}`)) {
    throw new Error(`content push: media path "${rel}" escapes the project media/ directory`);
  }
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`content push: referenced local media file "media/${rel}" does not exist`);
  }
  const type = mediaMimeOf(absPath);
  if (!type) {
    throw new Error(`content push: unsupported media file type for "media/${rel}" (allowed: png, jpg, jpeg, gif, webp, avif, mp4, webm)`);
  }
  const bytes = fs.readFileSync(absPath);
  if (bytes.byteLength <= 0) {
    throw new Error(`content push: local media file "media/${rel}" is empty`);
  }
  const limit = type.startsWith('video/') ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (bytes.byteLength > limit) {
    throw new Error(`content push: local media file "media/${rel}" (${bytes.byteLength} bytes) exceeds the ${limit / 1024 / 1024} MB limit`);
  }
  return {
    absPath,
    name: path.basename(rel),
    type,
    size: bytes.byteLength,
    sha256: sha256Hex(bytes),
    bytes,
  };
}

function normalizedSlugName(name, type) {
  const ext = mediaExtOf(type, name).slice(1);
  const base = name
    .replace(/\.[^.]*$/, '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'media';
  return `${base}.${ext}`;
}

/**
 * Plans local-to-remote media synchronization for `contentPush`.
 * Deduplicates by SHA-256 (both locally across identical files and against remote inventory),
 * detects fail-closed filename/hash conflicts, and flags private media blocked from silent publication.
 */
export async function planPushMedia(root, entities, {
  site,
  call,
  publish = false,
  publishMedia = false,
  overwrite = false,
}) {
  const refs = collectLocalMediaRefs(entities);
  if (refs.length === 0) {
    return {
      items: [],
      uploads: [],
      reused: [],
      conflicts: [],
      privateBlocking: [],
      toPublish: [],
      rewrites: [],
    };
  }

  const listed = await call('list_media', { site });
  const remoteItems = Array.isArray(listed?.items) ? listed.items : [];
  const remoteBySha = new Map();
  const remoteByName = new Map();
  for (const item of remoteItems) {
    if (typeof item?.sha256 === 'string' && !remoteBySha.has(item.sha256)) {
      remoteBySha.set(item.sha256, item);
    }
    if (typeof item?.name === 'string') {
      const key = item.name.toLowerCase();
      if (!remoteByName.has(key)) remoteByName.set(key, []);
      remoteByName.get(key).push(item);
    }
  }

  const items = [];
  const uploads = [];
  const reused = [];
  const conflicts = [];
  const privateBlocking = [];
  const toPublish = [];
  const rewrites = [];
  const plannedBySha = new Map();

  for (const ref of refs) {
    const file = validateLocalMediaFile(root, ref.rel);
    const remoteMatch = remoteBySha.get(file.sha256) ?? null;
    const priorLocal = plannedBySha.get(file.sha256) ?? null;

    let action;
    let remote = remoteMatch;
    if (remoteMatch) {
      action = 'reuse';
    } else if (priorLocal) {
      action = 'dedup-local';
    } else {
      const slug = normalizedSlugName(file.name, file.type);
      const sameName = remoteByName.get(slug) ?? remoteByName.get(file.name.toLowerCase()) ?? [];
      const conflicting = sameName.find((item) => item.sha256 !== file.sha256) ?? null;
      if (conflicting && !overwrite) {
        conflicts.push({
          rel: ref.rel,
          name: file.name,
          localSha256: file.sha256,
          remoteSha256: conflicting.sha256,
          remoteReference: conflicting.reference,
        });
        action = 'conflict';
      } else {
        action = 'upload';
      }
    }

    const currentlyPublished = remote?.published === true;
    const needsPublish = publish && !currentlyPublished;
    const visibility = currentlyPublished
      ? 'public'
      : needsPublish
        ? (publishMedia ? 'private -> public (--publish-media)' : 'private (blocks --publish without --publish-media)')
        : 'private';

    const planned = {
      rel: ref.rel,
      rawRefs: [...ref.rawRefs],
      entities: ref.entities,
      scopeId: ref.scopeId,
      file,
      action,
      remote,
      primaryRel: priorLocal ? priorLocal.rel : ref.rel,
      currentlyPublished,
      needsPublish,
      visibility,
    };

    items.push(planned);
    if (!priorLocal && action !== 'conflict') plannedBySha.set(file.sha256, planned);

    if (action === 'upload') uploads.push(planned);
    if (action === 'reuse' || action === 'dedup-local') reused.push(planned);
    if (needsPublish) {
      if (publishMedia) toPublish.push(planned);
      else privateBlocking.push(planned);
    }

    for (const raw of planned.rawRefs) {
      rewrites.push({
        entities: planned.entities,
        from: raw,
        to: remote?.reference ?? `<upload:${ref.rel}>`,
        visibility,
      });
    }
  }

  return { items, uploads, reused, conflicts, privateBlocking, toPublish, rewrites };
}

/** Executes a push media plan (uploads, optional explicit publish, and returns string replacement map). */
export async function executePushMedia(plan, {
  site,
  call,
  fetchImpl = fetch,
  log = () => {},
}) {
  if (plan.conflicts.length > 0) {
    const lines = plan.conflicts.map(
      (c) => `media/${c.rel} (local ${c.localSha256.slice(0, 12)} vs remote ${c.remoteSha256.slice(0, 12)})`,
    );
    throw new Error(
      `content push: media conflict detected for ${lines.join(', ')}. Pass --overwrite to upload new assets and re-point references, or rename the local file.`,
    );
  }
  if (plan.privateBlocking.length > 0) {
    const files = plan.privateBlocking.map((item) => `media/${item.rel}`).join(', ');
    throw new Error(
      `content push: private media cannot be made public silently (${files}). Re-run with --publish --publish-media to publish those media assets, or omit --publish to push private drafts.`,
    );
  }

  const uploadedBySha = new Map();
  const uploaded = [];
  const published = [];

  for (const item of plan.uploads) {
    try {
      const issued = await call('media_upload_url', {
        site,
        scopeId: item.scopeId,
        name: item.file.name,
        type: item.file.type,
        size: item.file.size,
        sha256: item.file.sha256,
      });
      const put = await fetchImpl(issued.upload.url, {
        method: issued.upload.method ?? 'PUT',
        headers: issued.upload.headers ?? {},
        body: item.file.bytes,
      });
      if (!put.ok) {
        await put.body?.cancel?.();
        throw new Error(`storage upload returned HTTP ${put.status}`);
      }
      await put.body?.cancel?.();
      const saved = await call('complete_media', { site, ticket: issued.ticket });
      uploadedBySha.set(item.file.sha256, saved);
      uploaded.push({
        rel: item.rel,
        reference: saved.reference,
        resourceId: saved.resourceId,
        incarnation: saved.incarnation,
        sha256: item.file.sha256,
        published: false,
      });
      log(`uploaded media/${item.rel} -> ${saved.reference} (private)`);
    } catch (error) {
      const doneNote = uploaded.length > 0 ? ` (${uploaded.length} earlier file(s) already saved and will be deduplicated on retry)` : '';
      throw new Error(`content push: failed uploading media/${item.rel}: ${error.message}${doneNote}`);
    }
  }

  const replacements = new Map();
  const resolvedBySha = new Map();
  for (const item of plan.items) {
    const target = item.remote ?? uploadedBySha.get(item.file.sha256);
    if (!target) continue;
    resolvedBySha.set(item.file.sha256, target);
    for (const raw of item.rawRefs) {
      replacements.set(raw, target.reference);
    }
  }

  const publishedRefs = new Set();
  for (const item of plan.toPublish) {
    const target = resolvedBySha.get(item.file.sha256);
    if (!target || publishedRefs.has(target.reference)) continue;
    const res = await call('publish_media', {
      site,
      resourceId: target.resourceId,
      incarnation: target.incarnation,
    });
    publishedRefs.add(target.reference);
    published.push({ rel: item.rel, reference: target.reference, url: res?.url ?? null });
    log(`published media/${item.rel} -> ${res?.url ?? target.reference}`);
  }

  return {
    replacements,
    uploaded,
    reused: plan.reused.map((item) => ({
      rel: item.rel,
      reference: (item.remote ?? uploadedBySha.get(item.file.sha256))?.reference ?? null,
      sha256: item.file.sha256,
      published: item.currentlyPublished,
    })),
    published,
  };
}

function safeLocalMediaFilename(remote, usedNames) {
  const raw = typeof remote?.name === 'string' && remote.name ? path.basename(remote.name) : `${remote.resourceId.slice(0, 8)}${mediaExtOf(remote?.type)}`;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || `${remote.resourceId.slice(0, 8)}.bin`;
  if (!usedNames.has(cleaned.toLowerCase())) {
    usedNames.add(cleaned.toLowerCase());
    return cleaned;
  }
  const ext = path.extname(cleaned);
  const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  const disambiguated = `${stem}-${remote.resourceId.slice(0, 8)}${ext}`;
  usedNames.add(disambiguated.toLowerCase());
  return disambiguated;
}

/** Plans remote-to-local media synchronization for `contentPull`. */
export async function planPullMedia(root, entities, {
  site,
  call,
  overwrite = false,
}) {
  const refs = collectCanonicalMediaRefs(entities);
  if (refs.length === 0) {
    return { items: [], downloads: [], reused: [], conflicts: [], rewrites: [] };
  }

  const listed = await call('list_media', { site });
  const remoteItems = Array.isArray(listed?.items) ? listed.items : [];
  const byRef = new Map();
  for (const item of remoteItems) {
    if (typeof item?.reference === 'string') byRef.set(item.reference, item);
  }

  const usedNames = new Set();
  const items = [];
  const downloads = [];
  const reused = [];
  const conflicts = [];
  const rewrites = [];

  for (const ref of refs) {
    const remote = byRef.get(ref.reference);
    if (!remote) {
      throw new Error(
        `content pull: referenced media ${ref.reference} (used by ${ref.entities.join(', ')}) is unavailable or not readable in site "${site}"`,
      );
    }
    const localName = safeLocalMediaFilename(remote, usedNames);
    const localRel = `media/${localName}`;
    const localAbs = path.join(root, localRel);
    const localUrl = `/${localRel}`;

    let action = 'download';
    let localSha256 = null;
    if (fs.existsSync(localAbs)) {
      localSha256 = sha256Hex(fs.readFileSync(localAbs));
      if (localSha256 === remote.sha256) {
        action = 'reuse';
      } else if (overwrite) {
        action = 'overwrite';
      } else {
        action = 'conflict';
      }
    }

    const planned = {
      reference: ref.reference,
      resourceId: ref.resourceId,
      incarnation: ref.incarnation,
      entities: ref.entities,
      localName,
      localRel,
      localAbs,
      localUrl,
      remote,
      localSha256,
      action,
      visibility: remote.published ? 'public' : 'private',
    };
    items.push(planned);
    if (action === 'download' || action === 'overwrite') downloads.push(planned);
    if (action === 'reuse') reused.push(planned);
    if (action === 'conflict') conflicts.push(planned);
    rewrites.push({
      entities: ref.entities,
      from: ref.reference,
      to: localUrl,
      visibility: planned.visibility,
    });
  }

  return { items, downloads, reused, conflicts, rewrites };
}

/** Executes a pull media plan: checks conflicts fail-closed, downloads bytes, returns replacement map. */
export async function executePullMedia(plan, {
  site,
  call,
  fetchImpl = fetch,
  log = () => {},
}) {
  if (plan.conflicts.length > 0) {
    const lines = plan.conflicts.map(
      (c) => `${c.localRel} (local ${c.localSha256.slice(0, 12)} vs remote ${c.remote.sha256.slice(0, 12)})`,
    );
    throw new Error(
      `content pull: local media conflict detected for ${lines.join(', ')}. Pass --overwrite to replace local media files.`,
    );
  }

  const downloaded = [];
  for (const item of plan.downloads) {
    const read = await call('read_media', {
      site,
      resourceId: item.resourceId,
      incarnation: item.incarnation,
    });
    let bytes;
    if (typeof read?.dataBase64 === 'string') {
      bytes = Buffer.from(read.dataBase64, 'base64');
    } else if (typeof read?.publicUrl === 'string') {
      const res = await fetchImpl(read.publicUrl);
      if (!res.ok) {
        await res.body?.cancel?.();
        throw new Error(`content pull: failed downloading ${item.localRel} from public URL (HTTP ${res.status})`);
      }
      bytes = Buffer.from(await res.arrayBuffer());
    } else {
      throw new Error(`content pull: read_media returned neither bytes nor publicUrl for ${item.reference}`);
    }
    fs.mkdirSync(path.dirname(item.localAbs), { recursive: true });
    fs.writeFileSync(item.localAbs, bytes);
    downloaded.push({
      rel: item.localRel,
      reference: item.reference,
      sha256: item.remote.sha256,
      published: item.remote.published === true,
      overwritten: item.action === 'overwrite',
    });
    log(`pulled ${item.localRel} (${item.visibility})`);
  }

  const replacements = new Map();
  for (const item of plan.items) {
    replacements.set(item.reference, item.localUrl);
  }

  return {
    replacements,
    downloaded,
    reused: plan.reused.map((item) => ({
      rel: item.localRel,
      reference: item.reference,
      sha256: item.remote.sha256,
      published: item.remote.published === true,
    })),
  };
}
