/**
 * Reproducible, idempotent migration library for PM-0119:
 *   1. Creates the 8 canonical first-party palette projects (`editor`, `media`, `experiments`,
 *      `telemetry`, `forge`, `ui-kit`, `blog-kit`, `i18n-kit`) with `owner` grants for the platform owner.
 *   2. Registers/transfers each brand in `tile_palettes` to its canonical owner project.
 *   3. Attaches `@mosetta/editor` (from `editor.<domain>`) and `@mosetta/ui-kit-react` (from `ui-kit.<domain>`)
 *      to `template` and active shared sites using Workbench, and migrates `project_palette_capabilities.source`
 *      from legacy `'host'` to canonical owner subdomains.
 *   4. Computes the pruned `projects/platform/index.json` keeping strictly `@mosetta/platform`
 *      only after verifying every migrated palette is published in its own `projects/<subdomain>/index.json`.
 */
import crypto from 'node:crypto';

export const CANONICAL_PALETTE_PROJECTS = Object.freeze([
  { subdomain: 'editor', palette: '@mosetta/editor', attachToTemplate: true },
  { subdomain: 'media', palette: '@mosetta/media-library', attachToTemplate: false },
  { subdomain: 'experiments', palette: '@mosetta/experiments', attachToTemplate: false },
  { subdomain: 'telemetry', palette: '@mosetta/telemetry', attachToTemplate: false },
  { subdomain: 'forge', palette: '@mosetta/forge', attachToTemplate: false },
  { subdomain: 'ui-kit', palette: '@mosetta/ui-kit-react', attachToTemplate: true },
  { subdomain: 'blog-kit', palette: '@mosetta/blog-kit', attachToTemplate: false },
  { subdomain: 'i18n-kit', palette: '@mosetta/i18n-kit', attachToTemplate: false },
]);

const PALETTE_OWNER_BY_BRAND = new Map(
  CANONICAL_PALETTE_PROJECTS.map((item) => [item.palette, item.subdomain]),
);

const DEFAULT_OWNER_ROLE = {
  id: 'owner',
  title: 'Owner',
  allowances: JSON.stringify([{ permission: '*', scopeId: '*' }]),
  includes: JSON.stringify([]),
};

const SELF_OUTBOUND_PALETTES = new Map([
  ['telemetry', { palette: '@mosetta/telemetry', version: '0.1.4' }],
  ['forge', { palette: '@mosetta/forge', version: '0.0.4' }],
]);

const PROD_HOST_RE = /(?:^|\.)mosetta\.(?:org|app)$/i;

/** Fail-closed guard refusing production domains unless explicitly overridden. */
export function assertSafeMigrationDomain(domain, { allowProd = false } = {}) {
  const clean = String(domain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!clean || !clean.includes('.')) {
    throw new Error(`Invalid target domain "${domain}"`);
  }
  if (!allowProd && PROD_HOST_RE.test(clean)) {
    throw new Error(`Refusing to target production domain "${clean}" without explicit --allow-prod`);
  }
  return clean;
}

/**
 * Computes the pruned `projects/platform/index.json` keeping only `@mosetta/platform`.
 * Throws if any migrated palette is missing from `verifiedCanonicalIndices`.
 */
export function buildPrunedPlatformIndex(platformIndex, verifiedCanonicalIndices) {
  if (!platformIndex || platformIndex.version !== 1 || !platformIndex.palettes) {
    throw new Error('Invalid projects/platform/index.json payload');
  }
  const platformEntry = platformIndex.palettes['@mosetta/platform'];
  if (!platformEntry) {
    throw new Error('projects/platform/index.json is missing @mosetta/platform');
  }
  const missing = [];
  for (const { subdomain, palette } of CANONICAL_PALETTE_PROJECTS) {
    const canonicalIndex = verifiedCanonicalIndices.get(subdomain);
    const published = canonicalIndex?.palettes?.[palette];
    if (!published?.latest) {
      missing.push(`${palette} in projects/${subdomain}/index.json`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Cannot prune projects/platform/index.json before canonical projects publish: ${missing.join(', ')}`);
  }
  return {
    version: 1,
    palettes: {
      '@mosetta/platform': platformEntry,
    },
  };
}

/**
 * Plans and optionally applies the SQL registry migration on any `ISqlDatabase`-compatible client.
 * Returns a deterministic summary of created/updated projects, brands, attachments, and capability rows.
 */
export async function migratePaletteProjectsInSql(db, options) {
  const domain = assertSafeMigrationDomain(options.domain, { allowProd: options.allowProd });
  const ownerIds = [...new Set((options.ownerUserIds ?? []).filter((id) => typeof id === 'string' && id.trim()))];
  if (ownerIds.length === 0) {
    throw new Error('At least one owner user ID is required');
  }
  const apply = options.apply === true;
  const now = options.now ?? new Date().toISOString();
  const templateSubdomain = (options.templateSubdomain ?? 'template').trim().toLowerCase();

  const summary = {
    domain,
    mode: apply ? 'apply' : 'dry-run',
    projectsCreated: [],
    projectsExisting: [],
    ownerGrantsAdded: [],
    brandsClaimed: [],
    brandsTransferred: [],
    templateAttachmentsAdded: [],
    siteAttachmentsAdded: [],
    capabilitiesMigrated: [],
  };

  const projectIdBySubdomain = new Map();
  for (const spec of CANONICAL_PALETTE_PROJECTS) {
    const existing = await db.prepare('SELECT id, subdomain, namespace FROM projects WHERE subdomain = ?')
      .bind(spec.subdomain).first();
    let projectId = existing?.id;
    if (!projectId) {
      projectId = options.newId ? options.newId(spec.subdomain) : crypto.randomUUID();
      summary.projectsCreated.push(spec.subdomain);
      if (apply) {
        const publicOrigin = `https://${spec.subdomain}.${domain}`;
        await db.batch([
          db.prepare(
            `INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, ready)
             VALUES (?, ?, 'active', 'shared', NULL, ?, ?, ?, ?, 1)`,
          ).bind(projectId, spec.subdomain, `projects/${projectId}/`, now, publicOrigin, spec.palette),
          db.prepare(
            `INSERT INTO project_roles (project_id, id, title, allowances, includes)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, id) DO NOTHING`,
          ).bind(projectId, DEFAULT_OWNER_ROLE.id, DEFAULT_OWNER_ROLE.title, DEFAULT_OWNER_ROLE.allowances, DEFAULT_OWNER_ROLE.includes),
          db.prepare(
            `INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at)
             VALUES (?, 'common', 'Common', 'common', '', 1, ?) ON CONFLICT (project_id, id) DO NOTHING`,
          ).bind(projectId, now),
        ]);
      }
    } else {
      summary.projectsExisting.push(spec.subdomain);
    }
    projectIdBySubdomain.set(spec.subdomain, projectId);

    for (const userId of ownerIds) {
      const grantExists = existing
        ? await db.prepare('SELECT 1 AS ok FROM grants WHERE project_id = ? AND user_id = ? AND role_id = ?')
          .bind(projectId, userId, 'owner').first()
        : null;
      if (!grantExists) {
        summary.ownerGrantsAdded.push({ subdomain: spec.subdomain, userId });
        if (apply) {
          await db.prepare(
            `INSERT INTO project_roles (project_id, id, title, allowances, includes)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, id) DO NOTHING`,
          ).bind(projectId, DEFAULT_OWNER_ROLE.id, DEFAULT_OWNER_ROLE.title, DEFAULT_OWNER_ROLE.allowances, DEFAULT_OWNER_ROLE.includes).run();
          await db.prepare(
            `INSERT INTO grants (project_id, user_id, role_id) VALUES (?, ?, 'owner')
             ON CONFLICT (project_id, user_id, role_id) DO NOTHING`,
          ).bind(projectId, userId).run();
        }
      }
    }

    const existingBrand = await db.prepare('SELECT brand, project_id, id FROM tile_palettes WHERE brand = ?')
      .bind(spec.palette).first();
    if (!existingBrand) {
      summary.brandsClaimed.push({ palette: spec.palette, subdomain: spec.subdomain });
      if (apply) {
        const paletteGuid = `pal_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
        await db.batch([
          db.prepare(
            `INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (brand) DO NOTHING`,
          ).bind(paletteGuid, spec.palette, projectId, now),
          db.prepare(
            `INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?)
             ON CONFLICT (project_id, brand) DO NOTHING`,
          ).bind(projectId, spec.palette, now),
        ]);
      }
    } else if (existingBrand.project_id !== projectId) {
      summary.brandsTransferred.push({ palette: spec.palette, fromProjectId: existingBrand.project_id, toSubdomain: spec.subdomain });
      if (apply) {
        await db.batch([
          db.prepare('UPDATE tile_palettes SET project_id = ? WHERE brand = ?').bind(projectId, spec.palette),
          db.prepare(
            `INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?)
             ON CONFLICT (project_id, brand) DO NOTHING`,
          ).bind(projectId, spec.palette, now),
        ]);
      }
    }
  }

  const templateProject = await db.prepare('SELECT id, subdomain FROM projects WHERE subdomain = ?')
    .bind(templateSubdomain).first();
  if (templateProject) {
    for (const spec of CANONICAL_PALETTE_PROJECTS.filter((item) => item.attachToTemplate)) {
      const attached = await db.prepare('SELECT 1 AS ok FROM palette_attachments WHERE project_id = ? AND brand = ?')
        .bind(templateProject.id, spec.palette).first();
      if (!attached) {
        summary.templateAttachmentsAdded.push({ template: templateSubdomain, palette: spec.palette, owner: spec.subdomain });
        if (apply) {
          await db.prepare(
            `INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?)
             ON CONFLICT (project_id, brand) DO NOTHING`,
          ).bind(templateProject.id, spec.palette, now).run();
        }
      }
    }
  }

  const sharedProjects = await db.prepare(
    `SELECT id, subdomain FROM projects WHERE mode = 'shared' AND status = 'active' AND ready = 1`,
  ).all();
  for (const row of sharedProjects.results ?? []) {
    const brands = row.subdomain === 'platform' ? ['@mosetta/editor'] : ['@mosetta/editor', '@mosetta/ui-kit-react'];
    for (const brand of brands) {
      if (row.subdomain === PALETTE_OWNER_BY_BRAND.get(brand)) continue;
      const attached = await db.prepare('SELECT 1 AS ok FROM palette_attachments WHERE project_id = ? AND brand = ?')
        .bind(row.id, brand).first();
      if (!attached && row.subdomain !== templateSubdomain) {
        summary.siteAttachmentsAdded.push({ subdomain: row.subdomain, palette: brand });
        if (apply) {
          await db.prepare(
            `INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?)
             ON CONFLICT (project_id, brand) DO NOTHING`,
          ).bind(row.id, brand, now).run();
        }
      }
    }
  }

  const hostPolicies = await db.prepare(
    `SELECT project_id, source, palette, version, revision, required_json, granted_json
     FROM project_palette_capabilities WHERE source = 'host'`,
  ).all();
  for (const row of hostPolicies.results ?? []) {
    const owner = PALETTE_OWNER_BY_BRAND.get(row.palette);
    if (!owner) continue;
    const alreadyMigrated = await db.prepare(
      'SELECT 1 AS ok FROM project_palette_capabilities WHERE project_id = ? AND source = ? AND palette = ?',
    ).bind(row.project_id, owner, row.palette).first();
    if (alreadyMigrated) continue;
    summary.capabilitiesMigrated.push({ projectId: row.project_id, palette: row.palette, fromSource: 'host', toSource: owner });
    if (apply) {
      await db.prepare(
        `INSERT INTO project_palette_capabilities (project_id, source, palette, version, revision, required_json, granted_json)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, source, palette) DO NOTHING`,
      ).bind(row.project_id, owner, row.palette, row.version, row.revision, row.required_json, row.granted_json).run();
    }
  }

  for (const [subdomain, spec] of SELF_OUTBOUND_PALETTES) {
    const ownerProjectId = projectIdBySubdomain.get(subdomain);
    if (!ownerProjectId) continue;
    const existingSelf = await db.prepare(
      'SELECT 1 AS ok FROM project_palette_capabilities WHERE project_id = ? AND source = ? AND palette = ?',
    ).bind(ownerProjectId, subdomain, spec.palette).first();
    if (existingSelf) continue;
    summary.capabilitiesMigrated.push({ projectId: ownerProjectId, palette: spec.palette, fromSource: 'self', toSource: subdomain });
    if (apply) {
      await db.prepare(
        `INSERT INTO project_palette_capabilities (project_id, source, palette, version, revision, required_json, granted_json)
         VALUES (?, ?, ?, ?, 1, '["host.outbound"]', '["host.outbound"]') ON CONFLICT (project_id, source, palette) DO NOTHING`,
      ).bind(ownerProjectId, subdomain, spec.palette, spec.version).run();
    }
  }

  return summary;
}
