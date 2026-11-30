import { describe, expect, it } from 'vitest';
import { platformRoutes } from '../src/platform/project';
import type { IProjectConfig } from '../src/platform/project';

function stubConfig(overrides: Partial<IProjectConfig> = {}): IProjectConfig {
  return {
    providers: [],
    providerOrigin: 'https://code.example.test',
    publicOrigin: 'https://platform.example.test',
    sessionSecret: null,
    authOrigin: null,
    people: new Map(),
    editPages: [],
    loader: null,
    translator: null,
    publicActions: null,
    provisioning: {} as IProjectConfig['provisioning'],
    ...overrides,
  };
}

describe('platformRoutes optional githubRoutes extension', () => {
  it('returns null when githubRoutes is not configured', async () => {
    const res = await platformRoutes.serve(
      new Request('https://platform.example.test/__mosetta__/github/connect'),
      stubConfig({ githubRoutes: null }),
    );
    expect(res).toBeNull();
  });

  it('delegates matching prefix requests to injected githubRoutes when provisioning is active', async () => {
    const seen: string[] = [];
    const res = await platformRoutes.serve(
      new Request('https://platform.example.test/__mosetta__/github/connect?return=/'),
      stubConfig({
        githubRoutes: {
          prefix: '/__mosetta__/github',
          handle: (req) => {
            seen.push(new URL(req.url).pathname);
            return new Response(null, { status: 302, headers: { location: '/github/connect?return=/' } });
          },
        },
      }),
    );
    expect(res?.status).toBe(302);
    expect(seen).toEqual(['/__mosetta__/github/connect']);
  });

  it('ignores injected githubRoutes when provisioning is null', async () => {
    const res = await platformRoutes.serve(
      new Request('https://site.example.test/__mosetta__/github/connect'),
      stubConfig({
        provisioning: null,
        githubRoutes: {
          prefix: '/__mosetta__/github',
          handle: () => new Response('unexpected', { status: 200 }),
        },
      }),
    );
    expect(res).toBeNull();
  });
});
