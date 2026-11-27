import { describe, expect, it, vi } from 'vitest';
import { PREVIEW_GRANT_PARAM, tradeViewLink } from '../../host-platform/src/host/gateKeeper';
import { signViewGrant } from '../../host-platform/src/tokens/tokens';
import type { IHostConfig } from '../../host-platform/src/host/hostConfigTypes';

const SECRET = 'unit-test-preview-session-secret-32b';
const NOW = new Date('2026-11-28T00:00:00.000Z');

async function makeGrantUrl(pathname: string, previewToken: string): Promise<string> {
  const grant = await signViewGrant(
    { sub: 'owner-1', via: 'oidc', login: 'owner' },
    'template.mosetta.link',
    {
      previewToken,
      override: null,
      resource: {
        target: {
          resourceId: 'res-1',
          incarnation: 'inc-1',
          accessVersion: 1,
        },
        proof: 'test-proof',
      },
    },
    SECRET,
    NOW,
    3600,
  );
  const url = new URL(`https://template.mosetta.link${pathname}`);
  url.searchParams.set('previewToken', previewToken);
  url.searchParams.set(PREVIEW_GRANT_PARAM, grant);
  return url.toString();
}

function makePreview(): NonNullable<IHostConfig['preview']> {
  return {
    issue: vi.fn(),
    open: vi.fn().mockResolvedValue({ projectId: 'proj-1', previewToken: 'workbenchTelemetryMetrics.r1', scopeId: 'common', accessVersion: 1 }),
    held: vi.fn().mockResolvedValue(null),
  };
}

describe('tradeViewLink on editPages (/workbench/*)', () => {
  it('blocks anonymous and non-editor visitors from trading previewGrant on /workbench/*', async () => {
    const url = await makeGrantUrl('/workbench/telemetry/metrics', 'workbenchTelemetryMetrics.r1');
    const preview = makePreview();

    // Anonymous visitor -> null (never trades)
    const anonRes = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: { caller: () => Promise.resolve(null), forward: vi.fn() } as unknown as IHostConfig['identity'],
    }, NOW);
    expect(anonRes).toBeNull();
    expect(preview.open).not.toHaveBeenCalled();

    // Signed-in user with no project permissions -> null (never trades)
    const nonEditorRes = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'viewer-1', via: 'oidc', login: 'viewer' },
          current: { may: [], scopeIds: [] },
        }),
        forward: vi.fn(),
      } as unknown as IHostConfig['identity'],
    }, NOW);
    expect(nonEditorRes).toBeNull();
    expect(preview.open).not.toHaveBeenCalled();
  });

  it('allows an already signed-in owner/editor to trade their previewGrant on /workbench/*', async () => {
    const url = await makeGrantUrl('/workbench/telemetry/metrics', 'workbenchTelemetryMetrics.r1');
    const preview = makePreview();

    const ownerRes = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'owner-1', via: 'oidc', login: 'owner' },
          current: { may: ['content.read', 'content.edit'], scopeIds: ['common'] },
        }),
        forward: vi.fn(),
      } as unknown as IHostConfig['identity'],
    }, NOW);

    expect(ownerRes).not.toBeNull();
    expect(ownerRes!.status).toBe(302);
    expect(ownerRes!.headers.get('location')).toBe('https://template.mosetta.link/workbench/telemetry/metrics?previewToken=workbenchTelemetryMetrics.r1');
    expect(ownerRes!.headers.get('set-cookie')).toContain('mosetta-preview.workbenchTelemetryMetrics.r1=');
    expect(preview.open).toHaveBeenCalledTimes(1);
  });

  it('never trades previewGrant on /api/server-action/* even for an owner', async () => {
    const url = await makeGrantUrl('/api/server-action/foo', 'home.r1');
    const preview = makePreview();
    const res = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'owner-1', via: 'oidc', login: 'owner' },
          current: { may: ['content.read', 'content.edit'], scopeIds: ['common'] },
        }),
        forward: vi.fn(),
      } as unknown as IHostConfig['identity'],
    }, NOW);
    expect(res).toBeNull();
    expect(preview.open).not.toHaveBeenCalled();
  });
});
