import { DEPS_INDEX_KEY, parseReleaseManifestKey } from '@mosetta/runtime/catalog';

export const RELEASE_BINDINGS_PREFIX = 'releases/bindings/';
export const RELEASE_SIDES = ['public', 'private'];

/** All the files below a canonical, versioned package prefix belong to one release. */
export function releaseArtifactBindingKey(side, key) {
  if (key.startsWith('deps/')) {
    return key === DEPS_INDEX_KEY ? null : `${RELEASE_BINDINGS_PREFIX}deps/${side}/${key.slice(5)}`;
  }
  const slash = key.indexOf('/', key.startsWith('@') ? key.indexOf('/') + 1 : 0);
  if (slash < 0) return null;
  const manifest = `${key.slice(0, slash)}/manifest.json`;
  return parseReleaseManifestKey(manifest) ? RELEASE_BINDINGS_PREFIX + manifest : null;
}

export function releaseManifestOfBinding(key) {
  if (!key.startsWith(RELEASE_BINDINGS_PREFIX)) return null;
  const manifest = key.slice(RELEASE_BINDINGS_PREFIX.length);
  return parseReleaseManifestKey(manifest) ? manifest : null;
}

export function isReleaseArtifactBindingKey(key) {
  return releaseManifestOfBinding(key) !== null || (
    key.startsWith(RELEASE_BINDINGS_PREFIX) && /^deps\/(public|private)\/.+/.test(key.slice(RELEASE_BINDINGS_PREFIX.length))
  );
}

export async function releaseArtifactHash(body) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Every entry is bound to this exact private marker, including one-sided packages. */
export function parseReleaseArtifactBinding(key, value) {
  if (!isReleaseArtifactBindingKey(key) || value?.version !== 1) return null;
  const binding = { version: 1, public: {}, private: {} };
  let count = 0;
  for (const side of RELEASE_SIDES) {
    const files = value[side];
    if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
    for (const [file, hash] of Object.entries(files)) {
      if (releaseArtifactBindingKey(side, file) !== key || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return null;
      binding[side][file] = hash;
      count++;
    }
  }
  return count ? binding : null;
}

/** A release the rules refuse — the message says what to raise; `conflicts` name it. */
export class ReleaseRefused extends Error {
  constructor(message, conflicts = []) {
    super(message);
    this.name = 'ReleaseRefused';
    this.conflicts = conflicts;
  }
}

export async function putAll(keys, write, concurrency) {
  let done = 0;
  const queue = [...keys];
  const worker = async () => {
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      await write(key);
      done++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, worker));
  return done;
}

async function failure(res) {
  return `${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`;
}

function artifactConflict(key) {
  return new ReleaseRefused(`deploy refused: ${key} is already in the store with other bytes — raise the version, build again and deploy`);
}

async function storedArtifactHash(store, key) {
  const res = await store.get(key);
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return null;
  }
  if (!res.ok) throw new Error(`release: reading ${key} failed (${await failure(res)})`);
  return releaseArtifactHash(new Uint8Array(await res.arrayBuffer()));
}

async function readBinding(store, key) {
  const text = await readBindingText(store, key);
  if (text === null) return null;
  const binding = parseReleaseArtifactBinding(key, JSON.parse(text));
  if (!binding) throw new Error(`release: ${key} is a malformed release binding`);
  return { binding, text };
}

function verifyBinding(key, existing, wanted, complete = false) {
  // A replan can omit already-catalogued files. It cannot change or extend the accepted set.
  for (const side of RELEASE_SIDES) {
    if (complete && Object.keys(existing[side]).length !== Object.keys(wanted[side]).length) throw artifactConflict(key);
    for (const [file, hash] of Object.entries(wanted[side])) {
      if (existing[side][file] !== hash) throw artifactConflict(key);
    }
  }
}

/** Reserve the actual file set before writing any canonical artifact, including its generated manifests. */
export async function bindArtifacts(stores, artifacts, concurrency) {
  const desired = new Map(), existingFiles = { public: new Set(), private: new Set() };
  for (const side of RELEASE_SIDES) {
    for (const key of [...artifacts[side].keys()].sort()) {
      const marker = releaseArtifactBindingKey(side, key);
      if (marker === null) continue;
      if (!desired.has(marker)) desired.set(marker, { version: 1, public: {}, private: {} });
      desired.get(marker)[side][key] = await releaseArtifactHash(artifacts[side].get(key));
    }
  }

  const bindings = new Map();
  await putAll([...desired.keys()], async (key) => {
    const held = await readBinding(stores.private, key);
    if (held) verifyBinding(key, held.binding, desired.get(key));
    bindings.set(key, held);
  }, concurrency);
  for (const side of RELEASE_SIDES) {
    const expected = new Map();
    for (const [marker, binding] of desired) {
      for (const [key, hash] of Object.entries(binding[side])) expected.set(key, { hash, required: false });
      const held = bindings.get(marker);
      for (const [key, hash] of Object.entries(held?.binding[side] ?? {})) {
        if (!expected.has(key)) expected.set(key, { hash, required: true });
      }
      const manifest = releaseManifestOfBinding(marker);
      // An existing legacy manifest on the other side cannot gain new files from a different build.
      if (manifest && !held && !Object.hasOwn(binding[side], manifest)) expected.set(manifest, { hash: null, required: false });
    }
    await putAll([...expected.keys()], async (key) => {
      const stored = await storedArtifactHash(stores[side], key);
      const { hash, required } = expected.get(key);
      if (stored === null) {
        if (required) throw new ReleaseRefused(`deploy refused: ${key} is bound to this version and still missing — retry with the full accepted build`);
        return;
      }
      if (stored !== hash) throw artifactConflict(key);
      existingFiles[side].add(key);
    }, concurrency);
  }
  // Dependency conflicts can change the manifests on a later plan. Settle them before
  // reserving the consumer's version, so a failed dependency claim cannot pin its manifest.
  const keys = [...desired.keys()];
  const dependencies = keys.filter((key) => releaseManifestOfBinding(key) === null);
  const packages = keys.filter((key) => releaseManifestOfBinding(key) !== null);
  const reserveBinding = async (key) => {
    const binding = desired.get(key);
    let held = bindings.get(key);
    if (!held) {
      const text = JSON.stringify(binding);
      if (Object.keys(binding.public).length > 0) {
        const published = await readBindingText(stores.public, key);
        if (published !== null && published !== await releaseArtifactHash(text)) throw artifactConflict(key);
      }
      await putBinding(stores.private, key, text);
      held = await readBinding(stores.private, key);
      if (!held) throw new Error(`release: ${key} is missing after reservation`);
      verifyBinding(key, held.binding, binding, true);
    }
    // Two targets may share the same public store. Bind that namespace to the private file set
    // without publishing private paths or hashes of individual files.
    if (Object.keys(held.binding.public).length > 0) {
      const digest = await releaseArtifactHash(held.text);
      const previous = await readBindingText(stores.public, key);
      if (previous === null) await putBinding(stores.public, key, digest, 'text/plain; charset=utf-8');
      const stored = previous ?? await readBindingText(stores.public, key);
      if (stored !== digest) throw artifactConflict(key);
    }
  };
  await putAll(dependencies, reserveBinding, concurrency);
  await putAll(packages, reserveBinding, concurrency);
  return existingFiles;
}

async function putBinding(store, key, text, contentType = 'application/json; charset=utf-8') {
  const result = await store.put(key, text, { contentType, ifNoneMatch: '*' });
  if (!result.ok && result.status !== 409 && result.status !== 412) throw new Error(`release: reserving ${key} failed (${await failure(result)})`);
  await result.arrayBuffer().catch(() => undefined);
}

async function readBindingText(store, key) {
  const res = await store.get(key);
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return null;
  }
  if (!res.ok) throw new Error(`release: reading ${key} failed (${await failure(res)})`);
  return res.text();
}
