import { MEDIA_LIST_PATH } from '@mosetta/content/media';
import { describe, expect, it, vi } from 'vitest';
import { McpMediaToolset, McpSiteCaller, McpUpgradeToolset } from '../src/mcp';

describe('McpUpgradeToolset & McpMediaReadToolset full argument & error coverage', () => {
  it('passes all optional arguments across plan, apply, list_batches, and rollback tools', async () => {
    const contentSpy = vi.fn((_site: string, action: string, input: Record<string, unknown>) => Promise.resolve({
      action,
      input,
    }));
    const toolset = new McpUpgradeToolset({ content: contentSpy } as unknown as McpSiteCaller);
    const byName = new Map(toolset.tools().map((t) => [t.name, t]));

    await byName.get('plan_upgrade')!.call({
      site: 'demo',
      palette: '@acme/ui',
      toVersion: '2.0.0',
    });
    expect(contentSpy).toHaveBeenLastCalledWith('demo', 'planPaletteUpgrade', {
      palette: '@acme/ui',
      toVersion: '2.0.0',
    });

    await byName.get('apply_upgrade')!.call({
      site: 'demo',
      palette: '@acme/ui',
      toVersion: '2.0.0',
      includeYellow: true,
      publish: true,
      entities: [{ kind: 'pages', name: 'home' }, { kind: 'prefabs', name: 'header' }],
    });
    expect(contentSpy).toHaveBeenLastCalledWith('demo', 'applyPaletteUpgrade', {
      palette: '@acme/ui',
      toVersion: '2.0.0',
      includeYellow: true,
      publish: true,
      entities: [{ kind: 'pages', name: 'home' }, { kind: 'prefabs', name: 'header' }],
    });

    await byName.get('list_upgrade_batches')!.call({
      site: 'demo',
      palette: '@acme/ui',
      limit: 5,
    });
    expect(contentSpy).toHaveBeenLastCalledWith('demo', 'listUpgradeBatches', {
      palette: '@acme/ui',
      limit: 5,
    });

    await byName.get('rollback_upgrade')!.call({
      site: 'demo',
      batchId: 'upg-123',
      dryRun: true,
      force: true,
    });
    expect(contentSpy).toHaveBeenLastCalledWith('demo', 'rollbackUpgradeBatch', {
      batchId: 'upg-123',
      dryRun: true,
      force: true,
    });

    expect(() => byName.get('apply_upgrade')!.call({
      site: 'demo',
      palette: 'BAD PALETTE!',
    })).toThrow(/palette/);
  });

  it('handles list_media filters and read_media redirect/404/500 error responses', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const inc = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const sha = 'a'.repeat(64);
    let mode: 'no-location' | '404' | '500' = 'no-location';
    const caller = new McpSiteCaller(
      {
        projectsDomain: 'mosetta.invalid',
        contentModule: () => Promise.resolve(null),
        sitesOf: () => Promise.resolve([]),
        fetch: (req: Request) => {
          const url = new URL(req.url);
          if (url.pathname === MEDIA_LIST_PATH) {
            return Promise.resolve(Response.json({ items: [] }));
          }
          if (mode === 'no-location') return Promise.resolve(new Response(null, { status: 302 }));
          if (mode === '404') return Promise.resolve(new Response(null, { status: 404 }));
          return Promise.resolve(new Response(null, { status: 500 }));
        },
      },
      { id: 'u1', login: 'dev', name: 'Dev' } as never,
      { authorization: 'Bearer tok' },
    );
    const tools = new Map(new McpMediaToolset(caller).tools().map((t) => [t.name, t]));

    expect(await tools.get('list_media')!.call({ site: 'demo', sha256: sha, limit: 10 })).toEqual({ items: [] });

    await expect(tools.get('read_media')!.call({ site: 'demo', resourceId: id, incarnation: inc }))
      .rejects.toThrow(/location header/);

    mode = '404';
    await expect(tools.get('read_media')!.call({ site: 'demo', resourceId: id, incarnation: inc }))
      .rejects.toThrow(/not found/);

    mode = '500';
    await expect(tools.get('read_media')!.call({ site: 'demo', resourceId: id, incarnation: inc }))
      .rejects.toThrow(/answered 500/);
  });
});
