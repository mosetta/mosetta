import { describe, expect, it } from 'vitest';
import { GrantCeilings } from '../../identity/src/identity';
import { AccessPolicy } from '../../identity/src/authorization';
import type { IConsentProject } from '../../identity/src/identity';
import type { IOperationDefinition } from '../../identity/src/authorization';

const operations: IOperationDefinition[] = [{ name: 'content.read', target: 'resource' }, { name: 'content.edit', target: 'resource' }, { name: 'code.release', target: 'project' }];
const owner = { may: [{ projectId: 'project', permission: '*', scopeId: '*' }] };
const source: IConsentProject = { projectId: 'project', scopeIds: ['common', 'blog'], operations, current: owner, selected: owner };

describe('immutable program consent ceilings', () => {
  it('expands Owner into concrete known operations and scopes in explicitly selected projects', () => {
    const ceiling = GrantCeilings.snapshot([source]);
    expect(ceiling).toEqual([
      { projectId: 'project', permission: 'content.read', scopeId: 'common' },
      { projectId: 'project', permission: 'content.read', scopeId: 'blog' },
      { projectId: 'project', permission: 'content.edit', scopeId: 'common' },
      { projectId: 'project', permission: 'content.edit', scopeId: 'blog' },
      { projectId: 'project', permission: 'code.release', scopeId: '*' },
    ]);
    const policy = new AccessPolicy('project', ['common', 'blog', 'future']);
    expect(policy.can({ may: ceiling }, 'content.edit', 'future')).toBe(false);
    expect(policy.can({ may: ceiling }, 'future.operation', 'common')).toBe(false);
    expect(new AccessPolicy('another', ['common']).can({ may: ceiling }, 'content.read', 'common')).toBe(false);
    expect(owner.may).toEqual([{ projectId: 'project', permission: '*', scopeId: '*' }]);
  });

  it('refuses a requested template not covered by the current person', () => {
    expect(() => GrantCeilings.snapshot([{ ...source, current: { may: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] } }]))
      .toThrow(expect.objectContaining({ code: 'INVALID_ISSUANCE' }));
    expect(() => GrantCeilings.snapshot([source, source])).toThrow();
  });

  it('removes disappeared operations and scopes without adding newly installed ones', () => {
    const ceiling = GrantCeilings.snapshot([source]);
    const current = GrantCeilings.current(ceiling, 'project', ['common', 'future'], [{ name: 'content.read', target: 'resource' }, { name: 'future.operation', target: 'resource' }]);
    expect(current).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
    expect(GrantCeilings.current(ceiling, 'another', ['common'], operations)).toEqual([]);
  });

  it('never reinterprets an old project wildcard as permission in new resource scopes', () => {
    const ceiling = GrantCeilings.snapshot([source]);
    expect(GrantCeilings.current(ceiling, 'project', ['common', 'blog', 'future'], [
      { name: 'code.release', target: 'resource' }, { name: 'content.read', target: 'project' },
    ])).toEqual([]);
  });

  it('rejects a non-concrete, malformed or duplicate persisted ceiling as a whole', () => {
    expect(GrantCeilings.parse(owner.may)).toBeNull();
    expect(GrantCeilings.parse([{ projectId: 'project', permission: 'content.read', scopeId: 'common', roleId: 'owner' }])).toBeNull();
    const one = { projectId: 'project', permission: 'content.read', scopeId: 'common' };
    expect(GrantCeilings.parse([one, one])).toBeNull();
    expect(GrantCeilings.parse([one, { projectId: 'project', permission: 'content.read', where: '/' }])).toBeNull();
    expect(GrantCeilings.parse([])).toEqual([]);
  });
});
