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

  it('filters declared mcp actions and legacy editor tools via project_mcp_overrides and blocks non-members fail-closed', async () => {
    const project: Partial<IProjectRecord> = {
      paletteCapabilities: [approved, { ...approved, palette: telemetry }],
    };
    const snapshot = { id: 'one', status: 'active', ready: true, ...project } as IProjectRecord;
    const modules = [
      entry(forge, ['check_code', 'release_code']),
      entry(telemetry, ['telemetry_schema', 'save_dashboard']),
      {
        module: '@mosetta/editor@0.0.181/content/server',
        handlers: [],
        actions: [
          { name: 'toolListPages', capabilities: ['content.read'], input: { type: 'object' }, tool: 'list_pages', description: 'List pages', readOnly: true },
          { name: 'toolEditDraft', capabilities: ['admin.api'], input: { type: 'object' }, tool: 'edit_draft', description: 'Edit draft' },
        ],
      },
      {
        module: 'shop@0.0.1/orders/server',
        handlers: [],
        actions: [{ name: 'listOrders', tool: 'list_orders', description: 'Shop tool', input: { type: 'object' } }],
      },
    ];

    const runWith = async (
      callerValue: unknown,
      mcpOverrides?: IHostConfig['mcpOverrides'],
    ) => {
      const config = {
        projectId: 'one',
        providers: [],
        siteCode: {},
        paletteService: {},
        mcpOverrides,
        identity: { caller: () => Promise.resolve(callerValue) },
        actionCapabilityAdmission: projectCapabilityAdmissionOf(() => Promise.resolve(snapshot)),
      } as unknown as IHostConfig;
      const res = await paletteMcpListing(config, Response.json({ modules }));
      const body = await res.json() as { modules: { actions: { tool?: string }[] }[] };
      return body.modules.flatMap((mod) => mod.actions.map((action) => action.tool).filter(Boolean));
    };

    // Fail-closed for anonymous, non-member, and cross-tenant callers (zero legacy or palette tool disclosure)
    expect(await runWith(null)).toEqual([]);
    expect(await runWith({ person: { id: 'stranger' }, current: { projectId: 'one', may: [], scopeIds: [] } })).toEqual([]);
    expect(await runWith({
      person: { id: 'other' },
      current: { projectId: 'other-project', may: [{ projectId: 'other-project', permission: '*', scopeId: '*' }], scopeIds: [] },
    })).toEqual([]);

    const ownerCaller = {
      person: { id: 'owner' },
      current: { projectId: 'one', may: [{ projectId: 'one', permission: '*', scopeId: '*' }], scopeIds: ['common'] },
    };
    expect(await runWith(ownerCaller)).toEqual(['check_code', 'release_code', 'telemetry_schema', 'save_dashboard', 'list_pages', 'edit_draft', 'list_orders']);

    // Legitimate project member with code.edit sees editor + permitted forge + read-only telemetry + legacy tools
    const codeEditorCaller = {
      person: { id: 'coder' },
      current: { projectId: 'one', may: [{ projectId: 'one', permission: 'code.edit', scopeId: '*' }], scopeIds: ['common'] },
    };
    expect(await runWith(codeEditorCaller)).toEqual(['check_code', 'telemetry_schema', 'list_pages', 'edit_draft', 'list_orders']);

    // Disable one action in forge and one legacy tool in editor
    expect(await runWith(ownerCaller, [
      { source: 'host', palette: forge, actionKey: 'sandbox.release_code', enabled: false },
      { source: 'host', palette: '@mosetta/editor', actionKey: 'content.toolEditDraft', enabled: false },
    ])).toEqual(['check_code', 'telemetry_schema', 'save_dashboard', 'list_pages', 'list_orders']);

    // Disable whole palette (telemetry and editor)
    expect(await runWith(ownerCaller, [
      { source: 'host', palette: telemetry, actionKey: '', enabled: false },
      { source: 'host', palette: '@mosetta/editor', actionKey: '', enabled: false },
    ])).toEqual(['check_code', 'release_code', 'list_orders']);
  });
});
