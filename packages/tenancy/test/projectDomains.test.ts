import { describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry, ProjectDomainName, SqlRegistry } from '../src/tenancy';
import type { IProjectRegistry } from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

async function verifyDomainsContract(registry: IProjectRegistry): Promise<void> {
  const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'u1', login: 'alice' });
  const created = await registry.create({ subdomain: 'shopdemo', owner: { id: user.id }, newcomerLimit: 5 });
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const projectId = created.project.id;

  const added = await registry.domains.add(projectId, 'Shop.Example.COM.');
  expect(added.ok).toBe(true);
  if (!added.ok) return;
  expect(added.record.domain).toBe('shop.example.com');
  expect(added.record.status).toBe('pending');
  expect(added.record.verificationToken).toMatch(/^mosetta-verify-/);

  // Pending domain is not served yet.
  expect(await registry.byCustomDomain('shop.example.com')).toBeNull();

  // Duplicate rejected.
  expect(await registry.domains.add(projectId, 'shop.example.com')).toMatchObject({ ok: false, code: 'DOMAIN_TAKEN' });

  // Invalid domains rejected.
  expect(await registry.domains.add(projectId, 'localhost')).toMatchObject({ ok: false, code: 'INVALID_DOMAIN' });
  expect(await registry.domains.add(projectId, '127.0.0.1')).toMatchObject({ ok: false, code: 'INVALID_DOMAIN' });

  // Mark verified -> now resolves via byCustomDomain.
  const verified = await registry.domains.markVerified(projectId, added.record.id);
  expect(verified?.status).toBe('verified');
  expect(verified?.verifiedAt).not.toBeNull();
  const resolved = await registry.byCustomDomain('SHOP.EXAMPLE.COM');
  expect(resolved?.id).toBe(projectId);

  // Remove -> no longer resolves.
  const removed = await registry.domains.remove(projectId, added.record.id);
  expect(removed?.domain).toBe('shop.example.com');
  expect(await registry.byCustomDomain('shop.example.com')).toBeNull();
}

describe('Project custom domains store (tenancy)', () => {
  it('reclaims expired pending names once and keeps the verified owner', async () => {
    const db = migrated();
    try {
      for (const storage of ['memory', 'sql']) {
        let clock = Date.parse('2026-03-01T00:00:00Z');
        const now = () => new Date(clock).toISOString();
        const registry = storage === 'memory' ? new MemoryRegistry({ now }) : new SqlRegistry(d1Like(db), { now });
        const owner = await registry.signIn({ issuer: 'https://idp.example', subject: 'test-domain', login: 'Owner' });
        const project = async (subdomain: string) => {
          const created = await registry.create({ subdomain, owner, newcomerLimit: 4 });
          if (!created.ok) throw new Error('test project creation failed');
          return created.project.id;
        };
        const a = await project('claim-one');
        const b = await project('claim-two');
        const name = 'pending.example.com';
        const first = await registry.domains.add(a, name);
        if (!first.ok) throw new Error('test claim failed');
        expect((await registry.domains.add(b, name)).ok).toBe(false);
        clock += 72 * 3_600_000;
        const claimants = await Promise.all([registry.domains.add(b, name), registry.domains.add(a, name)]);
        expect(claimants.filter((one) => one.ok)).toHaveLength(1);
        const winner = claimants.find((one) => one.ok);
        if (!winner?.ok) throw new Error('test claim expired');
        expect(await registry.domains.markVerified(a, first.record.id)).toBeNull();
        expect((await registry.domains.markVerified(winner.record.projectId, winner.record.id))?.status).toBe('verified');
        clock += 96 * 3_600_000;
        expect((await registry.domains.add(a, name)).ok).toBe(false);
        expect((await registry.byCustomDomain(name))?.id).toBe(winner.record.projectId);
      }
    } finally {
      db.close();
    }
  });
  it('validates and normalizes domain names cleanly', () => {
    expect(ProjectDomainName.normalize('  Blog.Acme.IO. ')).toBe('blog.acme.io');
    expect(ProjectDomainName.txtRecordHost('blog.acme.io')).toBe('_mosetta.blog.acme.io');
    for (const bad of ['', 'singlelabel', '10.0.0.1', 'foo.local', 'bar.internal', 'https://a.com', 'a..b.com', '-bad.com']) {
      expect(ProjectDomainName.normalize(bad)).toBeNull();
    }
  });

  it('supports CRUD and verified lookup in MemoryRegistry', async () => {
    await verifyDomainsContract(new MemoryRegistry());
  });

  it('supports CRUD, uniqueness, caching, and cascade delete in SqlRegistry + CachedRegistry', async () => {
    const db = migrated();
    const sql = new SqlRegistry(d1Like(db));
    const cached = new CachedRegistry(sql);
    await verifyDomainsContract(cached);

    const project = await sql.bySubdomain('shopdemo');
    expect(project).not.toBeNull();
    if (project) {
      const added = await cached.domains.add(project.id, 'custom.acme.org');
      if (added.ok) await cached.domains.markVerified(project.id, added.record.id);
      expect(await cached.remove(project.id)).toBe(true);
      expect(await cached.byCustomDomain('custom.acme.org')).toBeNull();
      expect(await sql.domains.list(project.id)).toEqual([]);
    }
  });
});
