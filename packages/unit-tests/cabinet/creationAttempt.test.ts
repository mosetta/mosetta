import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class BrowserStorage implements Storage {
  private readonly rows = new Map<string, string>();

  get length() {
    return this.rows.size;
  }

  clear() {
    this.rows.clear();
  }

  key(index: number) {
    return [...this.rows.keys()][index] ?? null;
  }

  getItem(key: string) {
    return this.rows.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.rows.set(key, value);
  }

  removeItem(key: string) {
    this.rows.delete(key);
  }
}
const load = () => import('../../../apps/cabinet/tiles/projects/creationAttempt');
beforeEach(() => {
  vi.resetModules(); vi.stubGlobal('sessionStorage', new BrowserStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('unresolved cabinet creation attempts', () => {
  it('checks the same server attempt after a lost response and browser reload', async () => {
    const first = await (await load()).CreationAttemptStore.open('person', 'create', { subdomain: 'mine' });
    vi.resetModules();
    const revisited = await (await load()).CreationAttemptStore.open('person', 'create', { subdomain: 'mine' });
    expect(revisited.requestId).toBe(first.requestId);
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.key(0)).not.toContain('mine');
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe(first.requestId);
  });
  it('does not reuse another person’s attempt or a changed interview intent', async () => {
    const { CreationAttemptStore } = await load();
    const first = await CreationAttemptStore.open('first', 'move-in', { subdomain: 'mine', onboarding: { about: 'one' } });
    expect((await CreationAttemptStore.open('second', 'move-in', { subdomain: 'mine', onboarding: { about: 'one' } })).requestId).not.toBe(first.requestId);
    expect((await CreationAttemptStore.open('first', 'move-in', { subdomain: 'mine', onboarding: { about: 'two' } })).requestId).not.toBe(first.requestId);
    expect((await CreationAttemptStore.open('first', 'move-in', { onboarding: { about: 'one' }, subdomain: 'mine' })).requestId).toBe(first.requestId);
  });
  it('allows a deliberately new attempt after a confirmed successful result', async () => {
    const { CreationAttemptStore } = await load();
    const first = await CreationAttemptStore.open('person', 'create', { subdomain: 'mine' });
    first.complete();
    vi.resetModules();
    expect((await (await load()).CreationAttemptStore.open('person', 'create', { subdomain: 'mine' })).requestId).not.toBe(first.requestId);
  });
  it('keeps retries stable in the current page when browser storage is denied', async () => {
    vi.stubGlobal('sessionStorage', { getItem: () => {
      throw new Error('denied');
    }, setItem: () => {
      throw new Error('denied');
    } });
    const { CreationAttemptStore } = await load();
    const first = await CreationAttemptStore.open('person', 'create', { subdomain: 'mine' });
    expect((await CreationAttemptStore.open('person', 'create', { subdomain: 'mine' })).requestId).toBe(first.requestId);
  });
});
