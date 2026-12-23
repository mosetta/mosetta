import { describe, expect, it } from 'vitest';
import { DISABLED_DISTRIBUTIONS_HEADER, DISABLED_EXTENSIONS_HEADER, PRIVATE_PAGE_HEADER, RETIRED_VERSIONS_HEADER } from '@mosetta/server/factoryGate';
import { PREVIEW_OVERRIDE_HEADER } from '@mosetta/server/previewOverride';
import { PUBLIC_ORIGIN_HEADER, SITE_ICON_HEADER } from '@mosetta/server/seo';
import { ProjectAccess, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { DRAFT_ACCESS_HEADER, IDENTITY_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { prepareRunnerInward, withActionSite } from '../src/host/hostHeaders';
import { withIdentity, withProjectIdentity } from '../src/host/gateKeeper';
import { MOSETTA_ICON } from '../src/host/siteIcon';

const config = { projectId: 'shop', scopeIds: ['common', 'common'], publicOrigin: 'https://shop.example', editPages: ['/workbench'] };
const spoofed = ['authorization', 'x-mosetta-service-extra', IDENTITY_HEADER, PROJECT_ACCESS_HEADER, DRAFT_ACCESS_HEADER, SITE_HEADER,
  PRIVATE_PAGE_HEADER, DISABLED_DISTRIBUTIONS_HEADER, DISABLED_EXTENSIONS_HEADER, RETIRED_VERSIONS_HEADER,
  PREVIEW_OVERRIDE_HEADER, PUBLIC_ORIGIN_HEADER, SITE_ICON_HEADER];
const headers = Object.fromEntries(spoofed.map(name => [name, 'forged']));

describe('project host request headers', () => {
  it('keeps the original headers private and recomputes each project and preview independently', () => {
    const input = new Request('https://shop.example/workbench/pages', { headers });
    const first = prepareRunnerInward(input, { ...config, renderDisabled: ['x'], retiredPaletteVersions: ['x@1'] }, { hasPreview: true, lookKey: 'demo:test' });
    const next = prepareRunnerInward(input, { ...config, projectId: 'other', editPages: [], publicOrigin: '' }, { hasPreview: false, lookKey: null });
    for (const name of spoofed) {
      expect(input.headers.get(name)).toBe('forged');
      if (name !== PROJECT_ACCESS_HEADER && name !== SITE_ICON_HEADER) expect(next.headers.get(name)).toBeNull();
    }
    expect(ProjectAccess.read(next)).toEqual({ projectId: 'other', scopeIds: ['common'] });
    expect(ProjectAccess.read(first)).toEqual({ projectId: 'shop', scopeIds: ['common'] });
    expect(first.headers.get(PRIVATE_PAGE_HEADER)).toBe('1');
    expect(first.headers.get(DRAFT_ACCESS_HEADER)).toBe('1');
    expect(first.headers.get(PREVIEW_OVERRIDE_HEADER)).toBe('demo:test');
    expect(first.headers.get(PUBLIC_ORIGIN_HEADER)).toBe(config.publicOrigin);
    expect(first.headers.get(SITE_ICON_HEADER)).toBe(MOSETTA_ICON);
    expect(first.headers.get(DISABLED_DISTRIBUTIONS_HEADER)).toBe('x');
    expect(first.headers.get(RETIRED_VERSIONS_HEADER)).toBe('x@1');
  });

  it('keeps the same bounded identity, scope validation and one-shot request body as the two-step path', async () => {
    const session = { sub: 'person', via: 'browser', login: 'Маша', iat: 1, exp: 5, kind: 'session' as const,
      sessionId: 'session', tokenId: 'token', through: ['bridge'] };
    const controller = new AbortController();
    const make = () => new Request('https://shop.example/api/server-action/test', {
      method: 'POST', headers, body: 'payload', signal: controller.signal,
    });
    const project = { projectId: 'shop', scopeIds: ['one', 'one', 'two'] };
    const expected = ProjectAccess.withContext(withIdentity(make(), session, []), project);
    const source = make();
    const actual = withProjectIdentity(source, session, project, []);
    expect([...actual.headers]).toEqual([...expected.headers]);
    expect(actual.headers.has('authorization')).toBe(false);
    expect(actual.headers.has('x-mosetta-service-extra')).toBe(false);
    expect(ProjectAccess.read(actual)).toEqual({ projectId: 'shop', scopeIds: ['one', 'two'] });
    expect(source.headers.get(PROJECT_ACCESS_HEADER)).toBe('forged');
    expect(await actual.text()).toBe(await expected.text());
    await expect(source.text()).rejects.toThrow();
    controller.abort();
    expect(actual.signal.aborted).toBe(true);
    const invalid = withProjectIdentity(make(), null, { projectId: '', scopeIds: ['one'] });
    expect(invalid.headers.has(PROJECT_ACCESS_HEADER)).toBe(false);
    expect(invalid.headers.has(IDENTITY_HEADER)).toBe(false);
    await invalid.body?.cancel();
  });

  it('preserves the POST bytes and abort signal across the runner and action boundaries', async () => {
    const controller = new AbortController();
    const body = new Uint8Array([0, 255, 13, 10, 234]);
    const input = new Request('https://shop.example/api/server-action/catalog/order', { method: 'POST', headers, body, signal: controller.signal });
    const inward = prepareRunnerInward(input, { ...config, disabledDistributions: ['a'], renderDisabled: ['b'] }, { hasPreview: true, lookKey: null });
    const action = withActionSite(inward, false);
    expect(inward.headers.get(DRAFT_ACCESS_HEADER)).toBe('1');
    expect(action.headers.has(DRAFT_ACCESS_HEADER)).toBe(false);
    expect(action.headers.get(SITE_HEADER)).not.toBe('forged');
    expect(action.headers.has(PRIVATE_PAGE_HEADER)).toBe(false);
    expect(action.headers.has('authorization')).toBe(false);
    expect(action.headers.get(DISABLED_DISTRIBUTIONS_HEADER)).toBe('a');
    expect(new Uint8Array(await action.arrayBuffer())).toEqual(body);
    expect(action.bodyUsed).toBe(true);
    controller.abort();
    expect(action.signal.aborted).toBe(true);
  });
});
