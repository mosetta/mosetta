import { describe, expect, it } from 'vitest';
import { ProjectAccess, ProjectAllowances, PROJECT_ACCESS_HEADER } from '../../server-action/src/access/access';

describe('the trusted project access context', () => {
  it('requires an explicit target and never infers it from the caller', () => {
    expect(ProjectAccess.of(new Request('https://site.test'))).toBeNull();
    const request = ProjectAccess.withContext(new Request('https://site.test'), { projectId: 'target', scopeIds: ['common', 'blog'] });
    const access = ProjectAccess.of(request)!;
    expect(access.can({ may: [{ projectId: 'source', permission: '*', scopeId: '*' }] }, 'content.edit', 'blog')).toBe(false);
    expect(access.can({ may: [{ projectId: 'target', permission: 'content.edit', scopeId: 'blog' }] }, 'content.edit', 'blog')).toBe(true);
    expect(access.can({ may: [{ projectId: 'target', permission: '*', scopeId: '*' }] }, 'content.edit', 'unknown')).toBe(false);
  });

  it('overwrites a client-supplied context with the host target', () => {
    const request = new Request('https://site.test', { headers: { [PROJECT_ACCESS_HEADER]: JSON.stringify({ projectId: 'victim', scopeIds: ['secret'] }) } });
    expect(ProjectAccess.read(ProjectAccess.withContext(request, { projectId: 'actual', scopeIds: ['common'] })))
      .toEqual({ projectId: 'actual', scopeIds: ['common'] });
  });

  it('rejects malformed and hybrid contexts instead of choosing a default project or scope', () => {
    for (const value of ['null', '[]', '{}', '{', JSON.stringify({ projectId: 'p', scopeIds: ['*'] }), JSON.stringify({ projectId: 'p', scopeIds: ['common'], where: 'pages/*' })]) {
      expect(ProjectAccess.of(new Request('https://site.test', { headers: { [PROJECT_ACCESS_HEADER]: value } }))).toBeNull();
    }
  });

  it('accepts only operation/scope pairs bound to a project, with no legacy wildcard or path aliases', () => {
    expect(ProjectAllowances.of({ may: [
      { permission: '*' }, { projectId: 'p', permission: 'content.*', scopeId: '*' },
      { projectId: 'p', permission: 'content.edit', where: 'pages/blog/*' },
      { projectId: 'p', permission: 'content.edit', scopeId: 'blog', where: 'pages/*' },
      { projectId: 'p', permission: 'content.edit', scopeId: 'blog' },
    ] })).toEqual([{ projectId: 'p', permission: 'content.edit', scopeId: 'blog' }]);
  });
});
