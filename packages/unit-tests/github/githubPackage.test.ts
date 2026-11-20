import { describe, expect, it } from 'vitest';
import { GITHUB_PREFIX, GithubError, authorizePage, backOf, handleGithub, installPage, repositoryTree } from '../../github/src/github';

describe('@mosetta/github standalone package (no Cloudflare)', () => {
  it('builds GitHub App install/authorize URLs and validates safe return paths', () => {
    expect(installPage('mosetta-app')).toBe('https://github.com/apps/mosetta-app/installations/new');
    expect(authorizePage('cid', 'https://cab.test/cb', 'st')).toContain('client_id=cid');
    expect(backOf('/start?step=2', 'sites.test')).toBe('/start?step=2');
    expect(backOf('//evil.example/steal', 'sites.test')).toBe('/start');
    expect(backOf('https://demo.sites.test/workbench', 'sites.test')).toBe('https://demo.sites.test/workbench');
    expect(backOf('https://other.example/workbench', 'sites.test')).toBe('/start');
  });

  it('redirects cabinet GitHub callback routes and rejects unknown steps', () => {
    const ok = handleGithub(new Request(`https://cab.test${GITHUB_PREFIX}/callback?code=abc&state=xyz`));
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toBe('/github/callback?code=abc&state=xyz');
    expect(handleGithub(new Request(`https://cab.test${GITHUB_PREFIX}/unknown`)).status).toBe(404);
    expect(handleGithub(new Request(`https://cab.test${GITHUB_PREFIX}/callback`, { method: 'POST' })).status).toBe(405);
  });

  it('filters repository trees through an injectable fetch port', async () => {
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/repos/acme/site')) return Promise.resolve(Response.json({ default_branch: 'main' }));
      return Promise.resolve(Response.json({
        tree: [
          { path: 'src/index.ts', type: 'blob' },
          { path: 'node_modules/pkg/index.js', type: 'blob' },
          { path: 'dist/out.js', type: 'blob' },
        ],
        truncated: false,
      }));
    };
    expect(await repositoryTree('tok', 'acme/site', fakeFetch)).toEqual({ paths: ['src/index.ts'], truncated: false });
    await expect(repositoryTree('tok', '../bad', fakeFetch)).rejects.toBeInstanceOf(GithubError);
  });
});
