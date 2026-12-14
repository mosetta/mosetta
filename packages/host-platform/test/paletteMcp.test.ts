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
});
