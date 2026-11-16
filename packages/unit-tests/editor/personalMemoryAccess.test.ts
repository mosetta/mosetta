import { describe, expect, it } from 'vitest';
import { personalMemoryAccess } from '../../editor/tiles/memory/personalAccess';
import { ProjectAccess } from '../../server-action/src/access/access';
import { pageCallerWord } from '../../server/src/siteComposition';

describe('personal memory authorization', () => {
  const request = ProjectAccess.withContext(new Request('https://site.test'), { projectId: 'project', scopeIds: ['common', 'blog'] });
  const person = { id: 'alice', via: 'oidc', login: 'Alice', may: [] };

  it('requires the person rather than a project owner role or Common access', () => {
    expect(personalMemoryAccess({ caller: person, request })).toBe(true);
    expect(personalMemoryAccess({ caller: { ...person, may: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] }, request })).toBe(true);
  });

  it('refuses both public render identities and display-only identities', () => {
    expect(personalMemoryAccess({ caller: pageCallerWord(JSON.stringify(person)), request })).toBe(false);
    expect(personalMemoryAccess({ caller: { id: person.id, via: person.via, login: person.login }, request })).toBe(false);
  });

  it('does not include personal history in a palette service delegation', () => {
    expect(personalMemoryAccess({ caller: { ...person, service: 'https://assistant.test' }, request })).toBe(false);
    expect(personalMemoryAccess({ caller: null, request })).toBe(false);
    expect(personalMemoryAccess({ caller: person, request: new Request('https://site.test') })).toBe(false);
  });
});
