import { describe, expect, it } from 'vitest';
import {
  buildPlatformInstallUrl,
  buildWorkbenchInstallUrl,
  deriveProjectCatalogUrl,
  discoverCatalogFromProject,
  InstallDeepLink,
  normalizeCatalogBaseUrl,
  parseInstallDeepLink,
  validateInstallOriginUrl,
  WELL_KNOWN_CATALOG_PATH,
} from '../src/install';

describe('@mosetta/app-kit/install', () => {
  it('validates HTTPS origins and rejects non-HTTPS, relative, credentialed, and private hosts', () => {
    expect(validateInstallOriginUrl('https://experiments.mosetta.link/some/path?x=1')).toEqual({
      ok: true,
      url: 'https://experiments.mosetta.link',
    });

    for (const bad of [
      '',
      '/relative',
      '//evil.example/path',
      'javascript:alert(1)',
      'data:text/html,hi',
      'http://experiments.mosetta.link',
      'https://user:pass@experiments.mosetta.link',
      'https://127.0.0.1:3000',
      'https://localhost:3000',
      'https://10.0.0.1',
      'https://192.168.1.5',
      'https://169.254.169.254',
      'https://[::1]',
      'https://sqld.internal',
      'https://singlehost',
    ]) {
      expect(validateInstallOriginUrl(bad).ok, bad).toBe(false);
    }

    expect(validateInstallOriginUrl('http://localhost:4123/foo', { allowLocalhost: true })).toEqual({
      ok: true,
      url: 'http://localhost:4123',
    });
    expect(validateInstallOriginUrl('http://127.0.0.1:4123', { allowLocalhost: true })).toEqual({
      ok: true,
      url: 'http://127.0.0.1:4123',
    });
    // Non-loopback http:// stays blocked even when allowLocalhost is true.
    expect(validateInstallOriginUrl('http://evil.example', { allowLocalhost: true }).ok).toBe(false);
  });

  it('normalizes catalog URLs by stripping index.json, query, and hash', () => {
    expect(normalizeCatalogBaseUrl('https://code.mosetta.link/projects/experiments/index.json?v=1#top')).toEqual({
      ok: true,
      url: 'https://code.mosetta.link/projects/experiments/',
    });
    expect(normalizeCatalogBaseUrl('https://code.mosetta.link/projects/experiments')).toEqual({
      ok: true,
      url: 'https://code.mosetta.link/projects/experiments/',
    });
    expect(normalizeCatalogBaseUrl('https://code.mosetta.link/projects/%2e%2e/secret/').ok).toBe(false);
  });

  it('parses ?from=, ?catalog=, and legacy ?catalog=1&url= deep-links with strict palette/version checks', () => {
    expect(parseInstallDeepLink('?from=https%3A%2F%2Fexperiments.mosetta.link')).toEqual({
      ok: true,
      link: { kind: 'from', from: 'https://experiments.mosetta.link' },
    });

    expect(parseInstallDeepLink('https://platform.mosetta.link/install?catalog=https://code.mosetta.link/projects/media/&palette=@mosetta/media-library&version=0.0.1')).toEqual({
      ok: true,
      link: {
        kind: 'catalog',
        catalog: 'https://code.mosetta.link/projects/media/',
        palette: '@mosetta/media-library',
        version: '0.0.1',
      },
    });

    expect(parseInstallDeepLink('?catalog=1&url=https://code.mosetta.link/projects/forge/&palette=@mosetta/forge')).toEqual({
      ok: true,
      link: {
        kind: 'catalog',
        catalog: 'https://code.mosetta.link/projects/forge/',
        palette: '@mosetta/forge',
      },
    });

    expect(parseInstallDeepLink('')).toMatchObject({ ok: false, code: 'MISSING_SOURCE' });
    expect(parseInstallDeepLink('?from=http://evil.example')).toMatchObject({ ok: false, code: 'INSECURE_URL' });
    expect(parseInstallDeepLink('?from=https://experiments.mosetta.link&palette=../bad')).toMatchObject({ ok: false, code: 'INVALID_PALETTE' });
    expect(parseInstallDeepLink('?from=https://experiments.mosetta.link&version=latest')).toMatchObject({ ok: false, code: 'INVALID_VERSION' });
  });

  it('builds safe platform and workbench install URLs and derives Mosetta project catalogs', () => {
    expect(deriveProjectCatalogUrl('https://experiments.mosetta.link')).toBe('https://code.mosetta.link/projects/experiments/');
    expect(deriveProjectCatalogUrl('https://platform.mosetta.link')).toBeNull();
    expect(deriveProjectCatalogUrl('https://mosetta.link')).toBeNull();

    expect(buildPlatformInstallUrl({
      platformOrigin: 'https://platform.mosetta.link',
      from: 'https://experiments.mosetta.link',
    })).toBe('https://platform.mosetta.link/install?from=https%3A%2F%2Fexperiments.mosetta.link');

    expect(buildPlatformInstallUrl({
      platformOrigin: 'javascript:alert(1)',
      from: 'https://experiments.mosetta.link',
    })).toBeNull();

    expect(buildWorkbenchInstallUrl({
      siteOrigin: 'https://demo.mosetta.link',
      catalog: 'https://code.mosetta.link/projects/experiments/index.json',
      palette: '@mosetta/experiments',
      version: '0.0.5',
    })).toBe(
      'https://demo.mosetta.link/workbench/palettes/new?catalog=https%3A%2F%2Fcode.mosetta.link%2Fprojects%2Fexperiments%2F&palette=%40mosetta%2Fexperiments&version=0.0.5',
    );

    expect(buildWorkbenchInstallUrl({
      siteOrigin: '//evil.example',
      catalog: 'https://code.mosetta.link/projects/experiments/',
    })).toBeNull();

    expect(InstallDeepLink.WELL_KNOWN_PATH).toBe(WELL_KNOWN_CATALOG_PATH);
  });

  it('discovers catalog via /.well-known/mosetta-catalog.json, X-Mosetta-Catalog header, or derived project store', async () => {
    const indexPayload = {
      version: 1,
      palettes: {
        '@mosetta/experiments': {
          title: 'Experiments',
          description: 'A/B testing and rollouts',
          latest: '0.0.5',
          versions: ['0.0.5', '0.0.4'],
          icon: 'icon.svg',
        },
      },
    };

    const wellKnownFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://experiments.mosetta.link${WELL_KNOWN_CATALOG_PATH}`) {
        return Promise.resolve(Response.json({
          version: 1,
          catalog: 'https://code.mosetta.link/projects/experiments/',
          palette: '@mosetta/experiments',
        }));
      }
      if (url === 'https://code.mosetta.link/projects/experiments/index.json') {
        return Promise.resolve(Response.json(indexPayload));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const discovered = await discoverCatalogFromProject(
      { kind: 'from', from: 'https://experiments.mosetta.link' },
      { fetchImpl: wellKnownFetch },
    );
    expect(discovered).toEqual({
      ok: true,
      catalog: {
        catalogUrl: 'https://code.mosetta.link/projects/experiments/',
        from: 'https://experiments.mosetta.link',
        selectedPalette: '@mosetta/experiments',
        selectedVersion: '0.0.5',
        discoveryMethod: 'well-known',
        palettes: [{
          palette: '@mosetta/experiments',
          title: 'Experiments',
          description: 'A/B testing and rollouts',
          latest: '0.0.5',
          versions: ['0.0.5', '0.0.4'],
          iconUrl: 'https://code.mosetta.link/projects/experiments/@mosetta/experiments@0.0.5/icon.svg',
        }],
      },
    });

    const headerFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://custom.example/' && init?.method === 'HEAD') {
        return Promise.resolve(new Response(null, { status: 200, headers: { 'x-mosetta-catalog': 'https://cdn.custom.example/catalog/' } }));
      }
      if (url === 'https://cdn.custom.example/catalog/index.json') {
        return Promise.resolve(Response.json(indexPayload));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const byHeader = await discoverCatalogFromProject(
      { kind: 'from', from: 'https://custom.example' },
      { fetchImpl: headerFetch },
    );
    expect(byHeader).toMatchObject({ ok: true, catalog: { discoveryMethod: 'header', catalogUrl: 'https://cdn.custom.example/catalog/' } });

    const derivedFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://code.mosetta.link/projects/media/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          palettes: { '@mosetta/media-library': { title: 'Media', latest: '0.0.1', versions: ['0.0.1'] } },
        }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const byDerived = await discoverCatalogFromProject(
      { kind: 'from', from: 'https://media.mosetta.link' },
      { fetchImpl: derivedFetch },
    );
    expect(byDerived).toMatchObject({
      ok: true,
      catalog: {
        discoveryMethod: 'derived',
        catalogUrl: 'https://code.mosetta.link/projects/media/',
        selectedPalette: '@mosetta/media-library',
      },
    });

    const emptyFetch: typeof fetch = () => Promise.resolve(Response.json({ version: 1, palettes: {} }));
    const invalid = await discoverCatalogFromProject(
      { kind: 'catalog', catalog: 'https://code.mosetta.link/projects/empty/' },
      { fetchImpl: emptyFetch },
    );
    expect(invalid).toMatchObject({ ok: false, code: 'INVALID_CATALOG' });
  });
});
