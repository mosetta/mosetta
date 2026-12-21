import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createServer } from '@mosetta/sql';
import { prepareTransfer } from '@mosetta/sql/transfer';

const binary = process.env.MOSETTA_SQL_BINARY;
const sha256 = process.env.MOSETTA_SQL_SHA256;

function clearOverrides(t) {
  for (const key of ['MOSETTA_SQL_BINARY', 'MOSETTA_SQL_SHA256']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
}

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'mosetta-sql-optional-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('never combines incomplete options, environment and packaged defaults', async t => {
  clearOverrides(t);
  const root = await directory(t);
  const path = join(root, 'unused');
  process.env.MOSETTA_SQL_BINARY = join(root, 'test.node');
  await assert.rejects(createServer({ path }), /SHA-256/);
  process.env.MOSETTA_SQL_SHA256 = '1'.repeat(64);
  await assert.rejects(prepareTransfer({ path, binary: process.env.MOSETTA_SQL_BINARY }), /SHA-256/);
  await assert.rejects(createServer({ path, sha256: '0'.repeat(64) }), /absolute/);
  delete process.env.MOSETTA_SQL_BINARY;
  await assert.rejects(prepareTransfer({ path }), /absolute/);
});

test('explains Windows and musl requirements before looking for a package', async t => {
  clearOverrides(t);
  const path = join(await directory(t), 'unused');
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  await assert.rejects(createServer({ path }), /Linux Node.js inside WSL2/);
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.mock.method(process.report, 'getReport', () => ({ header: {} }));
  await assert.rejects(prepareTransfer({ path }), /glibc/);
});

const target = `${process.platform}-${process.arch}`;
const supported = target === 'darwin-arm64' || (
  ['linux-x64', 'linux-arm64'].includes(target) && process.report.getReport().header.glibcVersionRuntime
);

test('checks the optional package and pins the digest in the wrapper', { skip: !supported }, async t => {
  clearOverrides(t);
  // Use only this test's local binary, regardless of the current release manifest.
  const root = await directory(t);
  const src = join(root, 'src');
  await cp(new URL('../src', import.meta.url), src, { recursive: true });
  const name = `@mosetta/sql-${target}`;
  const version = '0.0.1';
  const files = { 'sqld.node': sha256 ?? '0'.repeat(64) };
  await writeFile(join(src, 'artifacts.json'), JSON.stringify({ [target]: { name, version, files } }));
  const sql = await import(pathToFileURL(join(src, 'sql.mjs')));
  const transfer = await import(pathToFileURL(join(src, 'transfer.mjs')));
  const path = join(root, 'data');
  await assert.rejects(sql.createServer({ path }), /--include=optional/);
  const pkg = join(root, 'node_modules', name);
  await mkdir(pkg, { recursive: true });
  const metadata = join(pkg, 'package.json');
  await writeFile(metadata, JSON.stringify({ name, version: '0.0.2' }));
  await assert.rejects(transfer.prepareTransfer({ path }), /Expected @mosetta\/sql-/);
  await writeFile(metadata, JSON.stringify({ name, version, exports: { './package.json': './package.json' } }));
  const addon = join(pkg, 'sqld.node');
  await writeFile(addon, 'wrong contents');
  await assert.rejects(sql.createServer({ path }), /SHA-256 mismatch/);
  if (!binary) return;

  await copyFile(binary, addon);
  assert.ok(await transfer.prepareTransfer({ path: join(root, 'destination') }));
  const server = await sql.createServer({ path });
  try {
    const db = await server.createDatabase('shop');
    assert.deepEqual((await db.execute('select 42')).rows, [[42n]]);
  } finally { await server.close(); }
});
