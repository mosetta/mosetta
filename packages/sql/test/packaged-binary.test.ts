import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  read: vi.fn(),
  realpath: vi.fn(),
  resolve: vi.fn(),
  load: vi.fn(),
}));
vi.mock('node:fs', () => ({ readFileSync: io.read, realpathSync: io.realpath }));
vi.mock('node:module', () => ({ createRequire: () => Object.assign(io.load, { resolve: io.resolve }) }));

const path = 'data';
const binary = resolve('platform/sqld.node');
const metadata = resolve('platform/package.json');
const contents = Buffer.from('local test addon');
const sha256 = createHash('sha256').update(contents).digest('hex');
const pkg = { name: '@mosetta/sql-linux-x64', version: '0.0.1' };
const artifact = { ...pkg, files: { 'sqld.node': sha256 } };
const binding = {
  start: () => 0, stop: () => 0, health: () => true,
  create: vi.fn(), query: vi.fn(), release: vi.fn(), fence: vi.fn(),
};

function platform(os: string, glibc?: string) {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: os },
    arch: { value: 'x64' },
    report: { value: { getReport: () => ({ header: { glibcVersionRuntime: glibc } }) } },
  }));
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('MOSETTA_SQL_BINARY', undefined);
  vi.stubEnv('MOSETTA_SQL_SHA256', undefined);
  platform('linux', '2.36');
  io.resolve.mockReturnValue(metadata);
  io.realpath.mockImplementation(file => file);
  io.load.mockReturnValue(binding);
  io.read.mockImplementation(file => {
    if (file instanceof URL && file.pathname.endsWith('/artifacts.json')) return JSON.stringify({ 'linux-x64': artifact });
    if (file === metadata) return JSON.stringify(pkg);
    if (file === binary) return contents;
    throw new Error(`Unexpected file: ${file}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it('resolves and verifies the platform package, reusing only the same loaded addon', async () => {
  const { createServer } = await import('../src/sql.mjs');
  const server = await createServer({ path, engine: 'auto' });
  expect(server.engine).toBe('libsql');
  expect(server.alive).toBe(true);
  expect(io.resolve).toHaveBeenCalledWith(pkg.name + '/package.json');
  expect(io.load).toHaveBeenCalledWith(binary);
  await server.close();
  await (await createServer({ path })).close();
  io.read.mockImplementationOnce(() => contents);
  await expect(createServer({ path, binary: resolve('other.node'), sha256 })).rejects.toThrow(/Restart Node/);
  expect(io.load).toHaveBeenCalledTimes(1);
});

it('uses a complete override without reading the manifest and never combines partial overrides', async () => {
  const { createServer } = await import('../src/sql.mjs');
  vi.stubEnv('MOSETTA_SQL_BINARY', binary);
  await expect(createServer({ path })).rejects.toThrow(/SHA-256/);
  vi.stubEnv('MOSETTA_SQL_SHA256', sha256);
  await expect(createServer({ path, sha256 })).rejects.toThrow(/absolute/);
  await expect(createServer({ path, binary })).rejects.toThrow(/SHA-256/);
  await (await createServer({ path })).close();
  vi.stubEnv('MOSETTA_SQL_BINARY', 'bad.node');
  await (await createServer({ path, binary, sha256 })).close();
  expect(io.read.mock.calls).toEqual([[binary], [binary]]);
  expect(io.resolve).not.toHaveBeenCalled();
});

it('diagnoses unsupported hosts before attempting to load code', async () => {
  const { createServer } = await import('../src/sql.mjs');
  platform('win32');
  await expect(createServer({ path })).rejects.toThrow(/WSL2/);
  platform('linux');
  await expect(createServer({ path })).rejects.toThrow(/glibc/);
  platform('linux', '2.33');
  await expect(createServer({ path })).rejects.toThrow(/glibc/);
  platform('darwin');
  await expect(createServer({ path })).rejects.toThrow(/darwin-x64/);
  expect(io.resolve).not.toHaveBeenCalled();
});

it('rejects missing or malformed wrapper pins before resolving any dependency', async () => {
  const { createServer } = await import('../src/sql.mjs');
  io.read.mockReturnValueOnce('invalid JSON');
  await expect(createServer({ path })).rejects.toThrow(/artifacts.json/);
  for (const invalid of [{ name: 'other' }, { version: '' }, { files: {} }]) {
    io.read.mockReturnValueOnce(JSON.stringify({ 'linux-x64': { ...artifact, ...invalid } }));
    await expect(createServer({ path })).rejects.toThrow(/Invalid @mosetta\/sql artifact/);
  }
  expect(io.resolve).not.toHaveBeenCalled();
});

it('rejects missing, substituted or unverified addons before loading native code', async () => {
  const { createServer } = await import('../src/sql.mjs');
  io.resolve.mockImplementationOnce(() => {
    throw new Error('not installed');
  });
  await expect(createServer({ path, engine: 'auto' })).rejects.toThrow(/--include=optional/);
  for (const invalid of [{ name: 'other' }, { version: '0.0.2' }]) {
    io.read.mockReturnValueOnce(JSON.stringify({ 'linux-x64': artifact }))
      .mockReturnValueOnce(JSON.stringify({ ...pkg, ...invalid }));
    await expect(createServer({ path })).rejects.toThrow(/Expected @mosetta\/sql-linux-x64@0.0.1/);
  }
  io.realpath.mockReturnValueOnce(resolve('other.js'));
  await expect(createServer({ path })).rejects.toThrow(/native .node file/);
  const stale = { ...artifact, files: { 'sqld.node': '0'.repeat(64) } };
  io.read.mockReturnValueOnce(JSON.stringify({ 'linux-x64': stale }));
  await expect(createServer({ path, engine: 'auto' })).rejects.toThrow(/SHA-256 mismatch/);
  expect(io.load).not.toHaveBeenCalled();
});

it('refuses a correctly hashed addon with an incomplete native API', async () => {
  const { createServer } = await import('../src/sql.mjs');
  io.load.mockReturnValueOnce({ ...binding, fence: undefined });
  await expect(createServer({ path })).rejects.toThrow(/Unsupported SQL binding/);
});
