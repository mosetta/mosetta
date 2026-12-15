import { afterEach, describe, expect, it } from 'vitest';
import { personalMemoryAccess } from '../../../node_modules/@mosetta/editor/tiles/memory/personalAccess';
import { ProjectAccess } from '../../server-action/src/access/access';
import { pageCallerWord } from '../../server/src/siteComposition';
import { createTestDi, overrideValue, useTestDiCleanup } from '../../testing/src/testing';
import { DevContentTransport } from '../../content/src/transport';
import type { IPersonalMemory, IPersonalConversation } from '../../server-action/src/core/personalMemory';
import { CALLER_TOKEN, PERSONAL_MEMORY_TOKEN } from '../../server-action/src/core/core';
import type { ICaller } from '../../server-action/src/core/core';
import { __createSyntheticServerActionToken } from '../../server-action/src/internal';
import memory from '../../../node_modules/@mosetta/editor/tiles/memory/memory.server';
import { z } from 'zod';

type TInput = Record<string, unknown>;

/** Run the real action schema, authorization and memory logic; storage stays in this unit fixture. */
function memoryActions(caller: ICaller | null, request: Request, ports: ReturnType<typeof memoryPorts>) {
  const testDi = createTestDi({
    services: memory.services.filter((service) => service !== DevContentTransport),
    overrides: [
      overrideValue(PERSONAL_MEMORY_TOKEN, ports.forPerson(typeof caller?.id === 'string' ? caller.id : '')),
      overrideValue(CALLER_TOKEN, caller),
    ],
  });
  const action = (name: string) => testDi.get(__createSyntheticServerActionToken<TInput, TInput>(name));
  const call = async (name: string, input: TInput) => {
    const selected = action(name);
    const parsed = selected.createSchema({ builder: z }).parse(input);
    if (!await selected.authorize({ caller, request, input: parsed, block: null })) return { status: caller ? 403 : 401, result: null };
    return { status: 200, result: await selected.action({ input: parsed, block: null }) };
  };
  return { action, call };
}

/** A domain-only DI fixture. Root/native SQL authority is exercised in personalWiring tests. */
function memoryPorts() {
  const people = new Map<string, Map<string, IPersonalConversation>>();
  let writes = 0;
  const forPerson = (personId: string): IPersonalMemory => {
    let rows = people.get(personId);
    if (!rows) {
      rows = new Map(); people.set(personId, rows);
    }
    const held = rows;
    const heads = () => [...held.values()].map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
    return {
      available: true,
      listConversations: () => Promise.resolve(heads()),
      readConversation: (id) => Promise.resolve(held.get(id) ?? null),
      keepConversation: (id, title, state) => {
        writes += 1; held.set(id, { id, title, state, updatedAt: new Date().toISOString() }); return Promise.resolve({ ok: true, conversations: heads() });
      },
      removeConversation: (id) => {
        writes += 1; held.delete(id); return Promise.resolve(heads());
      },
      takeTask: () => Promise.resolve(null),
    };
  };
  return { forPerson, writes: () => writes };
}

describe('personal memory authorization', () => {
  useTestDiCleanup(afterEach);
  const request = ProjectAccess.withContext(new Request('https://site.test'), { projectId: 'project', scopeIds: ['common', 'blog'] });
  const person = { id: 'u_00000000000000000000000000000001', via: 'oidc', login: 'Alice', kind: 'session', may: [] };

  it('requires the person rather than a project owner role or Common access', () => {
    expect(personalMemoryAccess({ caller: person, request })).toBe(true);
    expect(personalMemoryAccess({ caller: person, request: ProjectAccess.withContext(new Request('https://site.test'), { projectId: 'project', scopeIds: ['blog'] }) })).toBe(true);
    expect(personalMemoryAccess({ caller: { ...person, may: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] }, request })).toBe(true);
  });

  it.each(['program', 'delegated', undefined])('refuses a %s caller even when its current project allowance is Owner', (kind) => {
    expect(personalMemoryAccess({ caller: { ...person, kind, may: [{ projectId: 'project', permission: '*', scopeId: '*' }] }, request })).toBe(false);
  });

  it('refuses both public render identities and display-only identities', () => {
    expect(personalMemoryAccess({ caller: pageCallerWord(JSON.stringify(person)), request })).toBe(false);
    expect(personalMemoryAccess({ caller: { id: person.id, via: person.via, login: person.login }, request })).toBe(false);
    expect(personalMemoryAccess({ caller: { ...person, may: undefined }, request })).toBe(false);
  });

  it('does not include personal history in a palette service delegation', () => {
    expect(personalMemoryAccess({ caller: { ...person, service: 'https://assistant.test' }, request })).toBe(false);
    expect(personalMemoryAccess({ caller: { via: 'service', kind: 'delegated', person }, request })).toBe(false);
    expect(personalMemoryAccess({ caller: null, request })).toBe(false);
    expect(personalMemoryAccess({ caller: person, request: new Request('https://site.test') })).toBe(false);
  });

  it('does not accept request body or routing claims as proof of an interactive person', () => {
    const forged = ProjectAccess.withContext(new Request('https://site.test', { method: 'POST', headers: { 'content-type': 'application/json',
      'x-mosetta-service-person': JSON.stringify(person) }, body: JSON.stringify({ ...person, personId: person.id, role: 'Owner', folder: 'conversations/' + person.id }) }), { projectId: 'project', scopeIds: ['common'] });
    expect(personalMemoryAccess({ caller: null, request: forged })).toBe(false);
    expect(personalMemoryAccess({ caller: { ...person, kind: 'program' }, request: forged })).toBe(false);
  });

  it('wires every self action to interactive admission and strips target-person selectors from its schema', async () => {
    const ports = memoryPorts();
    const { writes } = ports;
    const inputs = [
      { name: 'listConversations', input: {} },
      { name: 'readConversation', input: { id: 'aaaaaaaa-1' } },
      { name: 'keepConversation', input: { id: 'aaaaaaaa-1', title: 'Private', state: { items: [], history: [] } } },
      { name: 'removeConversation', input: { id: 'aaaaaaaa-1' } },
      { name: 'takeTask', input: {} },
    ];
    for (const kind of ['program', 'delegated', undefined]) {
      const selected = memoryActions({ ...person, kind, may: [{ projectId: 'project', permission: '*', scopeId: '*' }] }, request, ports);
      for (const { name, input } of inputs) {
        const forged = { ...input, personId: person.id, folder: 'conversations/' + person.id, role: 'Owner' };
        const schema = selected.action(name).createSchema({ builder: z });
        expect(schema.parse(forged)).toEqual(input);
        expect(await selected.call(name, forged), name + ':' + kind).toEqual({ status: 403, result: null });
      }
    }
    expect(writes()).toBe(0);
  });

  it('lets an interactive session with no project grants keep only its own history; body person/folder claims cannot select another person', async () => {
    const ports = memoryPorts();
    const { writes } = ports;
    const noCommon = ProjectAccess.withContext(new Request('https://site.test'), { projectId: 'project', scopeIds: ['blog'] });
    const bob = { ...person, id: 'u_00000000000000000000000000000002', login: 'Bob' };
    const aliceActions = memoryActions(person, noCommon, ports);
    const bobActions = memoryActions(bob, noCommon, ports);
    const id = 'aaaaaaaa-1';
    const state = { items: ['Alice private'], history: [] };
    expect(await aliceActions.call('keepConversation', { id, title: 'Alice', state })).toMatchObject({ status: 200, result: { ok: true } });
    const forged = { id, personId: person.id, folder: 'conversations/' + person.id, role: 'Owner' };
    expect(await bobActions.call('readConversation', forged)).toEqual({ status: 200, result: { conversation: null } });
    const parsed: unknown = bobActions.action('readConversation').createSchema({ builder: z }).parse(forged);
    expect(parsed).toEqual({ id });
    expect(await bobActions.call('keepConversation', { ...forged, title: 'Bob', state: { items: ['Bob private'], history: [] } })).toMatchObject({ status: 200, result: { ok: true } });
    expect(await aliceActions.call('readConversation', { id })).toMatchObject({ status: 200, result: { conversation: { title: 'Alice', state } } });
    expect(await bobActions.call('removeConversation', forged)).toEqual({ status: 200, result: { conversations: [] } });
    expect(await aliceActions.call('listConversations', {})).toMatchObject({ status: 200, result: { conversations: [{ id, title: 'Alice' }] } });
    const before = writes();
    const program = memoryActions({ ...person, kind: 'program', may: [{ projectId: 'project', permission: '*', scopeId: '*' }] }, noCommon, ports);
    expect(await program.call('keepConversation', { id, title: 'Program', state })).toEqual({ status: 403, result: null });
    expect(writes()).toBe(before);
  });
});
