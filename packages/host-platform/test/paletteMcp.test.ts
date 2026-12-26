import { describe, expect, it, vi } from 'vitest';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { paletteMcpListing } from '../src/host/paletteMcp';
import { projectCapabilityAdmissionOf } from '../src/host/projectCapabilityAdmission';
import type { IProjectRecord } from '@mosetta/tenancy';

const forge = '@mosetta/forge';
const telemetry = '@mosetta/telemetry';
const approved = { source: 'host', palette: forge, version: '1.0.0', required: ['host.outbound'], granted: ['host.outbound'], revision: 1 } as const;

function entry(palette: string, names: string[]) {
  return {
    module: `${palette}@1.0.0/sandbox/server`, handlers: [],
    actions: names.map((name) => ({
      name, capabilities: ['host.outbound'], input: { type: 'object' },
      mcp: { name, description: name, readOnly: name !== 'save_dashboard' },
    })),
  };
}

async function list(project: Partial<IProjectRecord>, permission: string, count = 0) {
  const snapshot = { id: 'one', status: 'active', ready: true, ...project } as IProjectRecord;
  const caller = vi.fn(() => Promise.resolve({
    person: { id: 'reader' },
    current: { projectId: 'one', may: [{ projectId: 'one', permission, scopeId: '*' }], scopeIds: [] },
  }));
  const config = {
    projectId: 'one', providers: [], siteCode: {}, paletteService: {}, disabledExtensions: project.disabledExtensions, identity: { caller },
    actionCapabilityAdmission: projectCapabilityAdmissionOf(() => Promise.resolve(snapshot)),
  } as unknown as IHostConfig;
  const modules = [
    entry(forge, ['check_code', 'release_code']),
    entry(telemetry, ['telemetry_schema', 'save_dashboard']),
    entry('custom', Array.from({ length: count }, (_, i) => 'local_' + i)),
  ];
  const res = await paletteMcpListing(config, Response.json({ modules }));
  const answer = await res.json() as { modules: { actions: { tool: string }[] }[] };
  return { tools: answer.modules.flatMap((mod) => mod.actions.map((action) => action.tool)), reads: caller.mock.calls.length };
}

describe('project palette MCP admission', () => {
  it('requires installation, a live capability, and the requested operation on the current project', async () => {
    expect((await list({}, '*')).tools).toEqual([]);
    const project = { paletteCapabilities: [approved, { ...approved, palette: telemetry }] };
    expect((await list(project, 'code.edit')).tools).toEqual(['check_code', 'telemetry_schema']);
    expect((await list({ ...project, disabledExtensions: [{ kind: 'point', palette: telemetry, name: 'mosetta.mcp-tools' }] }, '*')).tools)
      .toEqual(['check_code', 'release_code']);
    expect((await list(project, 'content.read')).tools).toEqual(['telemetry_schema']);
    expect((await list(project, '*')).tools).toEqual(['check_code', 'release_code', 'telemetry_schema', 'save_dashboard']);
    expect((await list({ ...project, disabledDistributions: [forge, telemetry] }, '*')).tools).toEqual([]);
    expect((await list({ paletteCapabilities: [{ ...approved, granted: [] }] }, '*')).tools).toEqual([]);
  });

  it('resolves the selected credential once for 2 and 32 actions on the same strong snapshot', async () => {
    for (const count of [2, 32]) {
      const result = await list({}, 'content.read', count);
      expect(result.tools).toHaveLength(count);
      expect(result.reads).toBe(1);
    }
  });

  it('hides built-in @mosetta/editor legacy tools and palette MCP tools from cross-tenant tokens and non-members', async () => {
    const project = { paletteCapabilities: [approved] };
    const snapshot = { id: 'one', status: 'active', ready: true, ...project } as IProjectRecord;
    const modules = [
      {
        module: '@mosetta/editor@0.0.181/content/server',
        handlers: [],
        actions: [{ name: 'listPages', tool: 'list_pages', description: 'List pages', input: { type: 'object' } }],
      },
      entry(forge, ['check_code', 'build_draft']),
      {
        module: 'shop@0.0.1/orders/server',
        handlers: [],
        actions: [{ name: 'listOrders', tool: 'list_orders', description: 'Public shop tool', input: { type: 'object' } }],
      },
    ];
    const makeConfig = (caller: () => Promise<unknown>) => ({
      projectId: 'one',
      providers: [],
      siteCode: {},
      paletteService: {},
      identity: { caller },
      actionCapabilityAdmission: projectCapabilityAdmissionOf(() => Promise.resolve(snapshot)),
    }) as unknown as IHostConfig;

    // Cross-tenant Bearer token issued for project "other" hitting project "one"
    const crossTenantRes = await paletteMcpListing(
      makeConfig(() => Promise.resolve({
        person: { id: 'outsider' },
        current: { projectId: 'other', may: [{ projectId: 'other', permission: '*', scopeId: '*' }], scopeIds: [] },
      })),
      Response.json({ modules }),
    );
    const crossTenantTools = ((await crossTenantRes.json()) as { modules: { actions: { tool: string }[] }[] }).modules
      .flatMap((mod) => mod.actions.map((action) => action.tool));
    expect(crossTenantTools).toEqual(['list_orders']);

    // Anonymous / non-member caller
    const anonRes = await paletteMcpListing(makeConfig(() => Promise.resolve(null)), Response.json({ modules }));
    const anonTools = ((await anonRes.json()) as { modules: { actions: { tool: string }[] }[] }).modules
      .flatMap((mod) => mod.actions.map((action) => action.tool));
    expect(anonTools).toEqual(['list_orders']);

    // Legitimate project member with code.edit sees editor + permitted forge tools
    const memberRes = await paletteMcpListing(
      makeConfig(() => Promise.resolve({
        person: { id: 'owner' },
        current: { projectId: 'one', may: [{ projectId: 'one', permission: 'code.edit', scopeId: '*' }], scopeIds: [] },
      })),
      Response.json({ modules }),
    );
    const memberTools = ((await memberRes.json()) as { modules: { actions: { tool: string }[] }[] }).modules
      .flatMap((mod) => mod.actions.map((action) => action.tool));
    expect(memberTools).toEqual(['list_pages', 'check_code', 'build_draft', 'list_orders']);
  });
});
