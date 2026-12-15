import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { aesGcmSealer, MemorySecrets, ProjectSecrets } from '../../server/src/secrets';
import { handleHostSecrets, SECRETS_PATH } from '../../host-platform/src/host/hostSecrets';
import { SecretsPolicy, SecretsRequestError, WorkbenchSecretsClient } from '../../../node_modules/@mosetta/editor/tiles/content/secretsClient';
import { SECRETS_SEGMENT, WorkbenchAddress } from '../../../node_modules/@mosetta/editor/tiles/workbench/workbenchAddress';
import { PagesPanelModel } from '../../../node_modules/@mosetta/editor/tiles/pagesPanel/pagesPanelModel';

const SEAL_KEY = btoa('s'.repeat(32));

function makeSecrets(): ProjectSecrets {
  return new ProjectSecrets(new MemorySecrets(), aesGcmSealer(() => Promise.resolve(SEAL_KEY)));
}

describe('PM-0015 Workbench Secrets policy, routing, and client', () => {
  it('round-trips /workbench/secrets through WorkbenchAddress and PagesPanelModel', () => {
    expect(SECRETS_SEGMENT).toBe('secrets');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/secrets', '/workbench', new URLSearchParams())).toEqual({ view: 'secrets' });
    expect(WorkbenchAddress.pathOfView('/workbench', { view: 'secrets' })).toEqual({ pathname: '/workbench/secrets', version: {} });
    expect(WorkbenchAddress.basePathOf('/workbench/secrets', '/workbench/secrets')).toBe('/workbench');
    expect(WorkbenchAddress.parseWorkbenchPath('/workbench/secrets/extra', '/workbench', new URLSearchParams())).toEqual({ view: 'home' });
    expect(PagesPanelModel.segmentOfView({ view: 'secrets' })).toBe('secrets');
  });

  it('validates names, modules, scopes, namespaces, and permission discovery', () => {
    expect(SecretsPolicy.buildScope('shop', '')).toBe('/shop');
    expect(SecretsPolicy.buildScope('shop', 'booking')).toBe('/shop/booking');
    expect(SecretsPolicy.buildScope('/', 'booking')).toBe('/');
    expect(SecretsPolicy.parseScope('/shop/booking', 'fallback')).toEqual({ namespace: 'shop', moduleName: 'booking' });
    expect(SecretsPolicy.parseScope('/', 'fallback')).toEqual({ namespace: '/', moduleName: '' });
    expect(SecretsPolicy.scopeWords('/', 'shop')).toBe('All palettes');
    expect(SecretsPolicy.scopeWords('/@host', 'shop')).toBe('Platform host (@host)');
    expect(SecretsPolicy.scopeWords('/shop', 'shop')).toBe('shop');
    expect(SecretsPolicy.scopeWords('/@mosetta/blog/posts', 'shop')).toBe('@mosetta/blog\u00A0· posts');
    expect(SecretsPolicy.scopeHint('/')).toContain('all tile palettes');
    expect(SecretsPolicy.scopeHint('@host')).toContain('platform host');
    expect(SecretsPolicy.scopeHint('@mosetta/docs', 'cli')).toContain('cli');
    expect(SecretsPolicy.collectNamespaces('docs', ['@mosetta/docs', '@mosetta/assistant'], [])).toEqual(['@mosetta/docs', '@mosetta/assistant']);
    expect(SecretsPolicy.defaultNamespace('docs', ['@mosetta/docs', '@mosetta/assistant'])).toBe('@mosetta/docs');
    expect(SecretsPolicy.validateName('D1_TOKEN')).toBeNull();
    expect(SecretsPolicy.validateName('bad-name')).toContain('D1_TOKEN');
    expect(SecretsPolicy.validateModule('booking')).toBeNull();
    expect(SecretsPolicy.validateModule('Bad-Tile')).toContain('booking');

    expect(SecretsPolicy.canManage(null)).toBeNull();
    expect(SecretsPolicy.canManage([])).toBe(false);
    expect(SecretsPolicy.canManage([{ permission: 'content.edit', scopeId: 'common' }])).toBe(false);
    expect(SecretsPolicy.canManage([{ permission: 'secrets.manage', scopeId: 'common' }])).toBe(false);
    expect(SecretsPolicy.canManage([{ permission: 'secrets.manage', scopeId: '*' }])).toBe(true);
    expect(SecretsPolicy.canManage([{ permission: '*', scopeId: '*' }])).toBe(true);

    expect(SecretsPolicy.collectNamespaces('shop', ['shop', 'blog'], [
      { scope: '/mailer/send', name: 'SMTP', secret: true, updatedAt: '2026-12-08T00:00:00.000Z', updatedBy: null },
      { scope: '/', name: 'ALL', secret: false, value: '1', updatedAt: '2026-12-08T00:00:00.000Z', updatedBy: null },
    ])).toEqual(['shop', 'blog', 'mailer']);
  });

  it('classifies 403 OWNER_ONLY, 501 NO_SECRETS, and server/network failures cleanly', async () => {
    const forbidden = new WorkbenchSecretsClient(SECRETS_PATH, () => Promise.resolve(new Response(
      JSON.stringify({ error: { code: 'OWNER_ONLY', message: 'only an owner manages secrets' } }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )));
    try {
      await forbidden.list();
      expect.unreachable('expected SecretsRequestError');
    } catch (caught) {
      expect(caught).toBeInstanceOf(SecretsRequestError);
      expect(AppError.isAppError<SecretsRequestError>(caught, 'SECRETS_REQUEST_ERROR')).toBe(true);
      expect(WorkbenchSecretsClient.classifyError(caught)).toEqual({ state: 'forbidden', message: 'only an owner manages secrets' });
    }

    const noSecrets = new WorkbenchSecretsClient(SECRETS_PATH, () => Promise.resolve(new Response(
      JSON.stringify({ error: { code: 'NO_SECRETS', message: 'no root key' } }),
      { status: 501, headers: { 'content-type': 'application/json' } },
    )));
    await expect(noSecrets.list().catch((e) => WorkbenchSecretsClient.classifyError(e)))
      .resolves.toEqual({ state: 'unavailable', message: 'no root key' });

    const broken = new WorkbenchSecretsClient(SECRETS_PATH, () => Promise.reject(new Error('network down')));
    await expect(broken.list().catch((e) => WorkbenchSecretsClient.classifyError(e)))
      .resolves.toEqual({ state: 'failed', message: 'network down' });
  });

  it('enforces owner permission, sealed masking, 501 NO_SECRETS, and cross-project isolation through handleHostSecrets', async () => {
    const secrets = makeSecrets();
    const actor = { via: 'workos', login: 'owner@mosetta.dev' };
    const call = (projectId: string, owner: boolean, method: string, body?: object, store: ProjectSecrets | null = secrets) => handleHostSecrets(
      new Request(`https://site-a.mosetta.dev${SECRETS_PATH}`, {
        method,
        ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      }),
      actor,
      store,
      projectId,
      owner,
    );

    // 501 when host has no root key configured
    const unconfigured = await call('proj-a', true, 'GET', undefined, null);
    expect(unconfigured.status).toBe(501);
    expect(await unconfigured.json()).toMatchObject({ error: { code: 'NO_SECRETS' } });

    // Owner creates sealed + plain secrets on proj-a
    const createdSealed = await call('proj-a', true, 'PUT', { scope: '/site-a', name: 'API_KEY', value: 'top-secret-123', secret: true });
    expect(createdSealed.status).toBe(200);
    const sealedPayload = await createdSealed.json() as { secrets: Array<{ name: string; secret: boolean; value?: string }> };
    expect(sealedPayload.secrets).toHaveLength(1);
    expect(sealedPayload.secrets[0].secret).toBe(true);
    expect(sealedPayload.secrets[0].value).toBeUndefined();
    expect(JSON.stringify(sealedPayload)).not.toContain('top-secret-123');

    const createdPlain = await call('proj-a', true, 'PUT', { scope: '/site-a', name: 'REGION', value: 'eu-central', secret: false });
    expect(createdPlain.status).toBe(200);

    // Non-owner is refused on GET/PUT/DELETE with 403 and data stays intact
    expect((await call('proj-a', false, 'GET')).status).toBe(403);
    expect((await call('proj-a', false, 'PUT', { scope: '/site-a', name: 'EVIL', value: 'x', secret: true })).status).toBe(403);
    expect((await call('proj-a', false, 'DELETE', { scope: '/site-a', name: 'API_KEY' })).status).toBe(403);

    // Cross-project isolation: proj-b cannot read or delete proj-a's secrets
    const projBList = await (await call('proj-b', true, 'GET')).json() as { secrets: unknown[] };
    expect(projBList.secrets).toEqual([]);
    const projBDelete = await call('proj-b', true, 'DELETE', { scope: '/site-a', name: 'API_KEY' });
    expect(projBDelete.status).toBe(404);

    // proj-a secrets remain untouched
    const projAList = await (await call('proj-a', true, 'GET')).json() as { secrets: Array<{ name: string }> };
    expect(projAList.secrets.map((s) => s.name).sort()).toEqual(['API_KEY', 'REGION']);
  });
});
