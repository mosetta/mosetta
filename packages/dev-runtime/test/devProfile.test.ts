import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openLocalDevProfile } from '../src/devProfile';

const projects: string[] = [];
function project(): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'mosetta profile '));
  projects.push(root);
  return root;
}

afterEach(() => {
  for (const dir of projects.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('keeps credentials and rotates the one-time link only while owning the profile', () => {
  const root = project();
  const log = vi.fn();
  const first = openLocalDevProfile(root, root, log);
  expect(log).toHaveBeenCalledOnce();
  expect(() => openLocalDevProfile(root, root)).toThrow('writer');
  const origin = 'http://127.0.0.1:49153';
  expect(JSON.parse(first.providersForOrigin(origin))).toEqual(first.registry);
  expect(first.registry[0].connector.credentials).toEqual(first.keys.read);
  expect(first.registry[1].connector.credentials).toEqual(first.keys.write);
  expect(fs.readFileSync(first.browserLinkPath, 'utf8').trim()).toBe(first.browserLink);
  expect(new URL(first.browserLink).searchParams.get('key')).toBe(first.contentProfile.bootstrap);
  first.release();
  expect(fs.existsSync(first.browserLinkPath)).toBe(false);
  fs.writeFileSync(join(root, '.gitignore'), '.mosetta/\n');
  const next = openLocalDevProfile(root, root, log);
  expect(log).toHaveBeenCalledOnce();
  expect(next.keys).toEqual(first.keys);
  next.providersForOrigin(origin);
  expect(next.browserLink).not.toBe(first.browserLink);
  first.release();
  expect(fs.existsSync(next.browserLinkPath)).toBe(true);
  expect(() => openLocalDevProfile(root, root)).toThrow('writer');
  next.release();
});

it('releases the writer when startup fails or a link was removed externally', () => {
  const app = project();
  const root = project();
  fs.writeFileSync(join(app, '.mosetta'), '');
  expect(() => openLocalDevProfile(app, root)).toThrow();
  fs.unlinkSync(join(app, '.mosetta'));
  const profile = openLocalDevProfile(app, root);
  profile.providersForOrigin('http://localhost:49153');
  fs.unlinkSync(profile.browserLinkPath);
  profile.release();
  openLocalDevProfile(app, root).release();
});
