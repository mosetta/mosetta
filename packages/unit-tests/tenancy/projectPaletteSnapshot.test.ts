import { describe, expect, it } from 'vitest';
import { PROJECT_WITH_PALETTES, SqlRegistryMappers } from '../../tenancy/src/sql/mappers';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from './sqlite';

function fixture() {
  const db = migrated();
  db.exec(`
    INSERT INTO projects(id, subdomain, namespace, status, mode, storage_prefix, created_at) VALUES
      ('p', 'shop', 'store', 'active', 'shared', 'projects/p/', 'now'),
      ('x', 'publisher', NULL, 'active', 'shared', 'projects/x/', 'now');
  `);
  return { db, registry: new SqlRegistry(d1Like(db)) };
}

describe('registry project palette snapshot', () => {
  it('distinguishes a missing project from a project without attachments', async () => {
    const { db, registry } = fixture();
    try {
      expect(await registry.bySubdomain('missing')).toBeNull();
      expect(await registry.byNamespace('shop')).toBeNull();
      const empty = await registry.byNamespace('publisher');
      expect(empty).toMatchObject({ id: 'x', palettes: [], servedPalettes: [] });
      expect(empty).not.toHaveProperty('paletteOwners');
    } finally {
      db.close();
    }
  });

  it('returns a single ordered snapshot with scoped owners, services and policies for all three lookups', async () => {
    const { db, registry } = fixture();
    try {
      db.exec(`
        INSERT INTO tile_palettes(brand, project_id, created_at) VALUES
          ('zulu', 'x', 'now'), ('bravo', 'p', 'now'), ('alpha', 'x', 'now'), ('other', 'x', 'now');
        INSERT INTO palette_attachments(project_id, brand, attached_at, served_by) VALUES
          ('p', 'bravo', '02', NULL), ('p', 'alpha', '02', 'publisher'),
          ('p', 'zulu', '01', 'publisher'), ('x', 'other', '01', NULL);
        INSERT INTO project_palette_capabilities VALUES
          ('p', 'local', '@alpha/shop', '1.0.0', 2, '["content.read"]', '["content.read"]');
        INSERT INTO project_palette_extensions VALUES
          ('p', 'local', '@alpha/shop', 'slot', 'shop.sidebar', 0, 'now');
        INSERT INTO project_external_tile_hosts(id, project_id, url, created_at) VALUES
          ('host', 'p', 'https://tiles.example', 'now');
        UPDATE projects SET disabled_distributions = '["@bravo/cart"]',
          retired_palette_versions = '["@alpha/shop@0.9.0"]' WHERE id = 'p';
      `);
      const rows = db.prepare(`${PROJECT_WITH_PALETTES} WHERE p.id = ?`).all('p');
      expect(rows).toHaveLength(1);
      const shop = await registry.bySubdomain('shop');
      expect(shop).toMatchObject({
        id: 'p', namespace: 'store', ready: true, retired: false,
        palettes: ['zulu', 'alpha', 'bravo'], servedPalettes: ['zulu', 'alpha'],
        paletteOwners: { zulu: 'publisher', alpha: 'publisher', bravo: 'shop' },
        disabledDistributions: ['@bravo/cart'], retiredPaletteVersions: ['@alpha/shop@0.9.0'],
        paletteCapabilities: [{ palette: '@alpha/shop', revision: 2, granted: ['content.read'] }],
        disabledExtensions: [{ palette: '@alpha/shop', kind: 'slot', name: 'shop.sidebar' }],
        externalTileHosts: [{ id: 'host', url: 'https://tiles.example' }],
      });
      expect(await registry.byId('p')).toEqual(shop);
      expect(await registry.byNamespace('store')).toEqual(shop);
      db.prepare('DELETE FROM palette_attachments WHERE project_id = ? AND brand = ?').run('p', 'alpha');
      expect((await registry.byId('p'))?.palettes).toEqual(['zulu', 'bravo']);
    } finally {
      db.close();
    }
  });

  it('still maps joined rows returned by existing adapters', () => {
    const row = {
      id: 'p', subdomain: 'shop', namespace: null, status: 'active', ready: 1, retired: 1,
      mode: 'shared', storage_bucket: null, storage_prefix: 'projects/p/', created_at: 'now',
      public_origin: null, disabled_distributions: null,
    };
    expect(SqlRegistryMappers.projectWithPalettes([
      { ...row, palette: 'zulu', served_by: 'publisher', owner_subdomain: 'publisher' },
      { ...row, palette: 'alpha', served_by: null },
    ])).toMatchObject({
      retired: true, palettes: ['zulu', 'alpha'], servedPalettes: ['zulu'], paletteOwners: { zulu: 'publisher' },
    });
  });
});
