/**
 * Build a custom canary tile (`canaryProbe`) with both client component and server action
 * reading a sealed secret (`CANARY_SECRET`) and a plain setting (`CANARY_PLAIN`) via SECRETS_TOKEN,
 * then push, cloud-check, and release it through the live Mosetta API.
 */
function canaryTileFiles(expectedSecret) {
  const commonTs = `import { ServerActionToken } from '@mosetta/server-action/core';

export interface ICanaryProbeInput {
  readonly expectedSecret: string;
}

export interface ICanaryProbeResult {
  readonly ok: boolean;
  readonly secretMatches: boolean;
  readonly plainValue: string | null;
}

export const probeSecretToken = new ServerActionToken<ICanaryProbeInput, ICanaryProbeResult>({
  actionName: 'probeSecret',
});
`;

  const serverTs = `import { defineServerSide, DiInject, DiServerAction, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, ISecrets, IServerActionPayload } from '@mosetta/server-action/server';
import { probeSecretToken } from './canaryProbeCommon';
import type { ICanaryProbeInput, ICanaryProbeResult } from './canaryProbeCommon';

@DiServerAction(probeSecretToken, { description: 'Canary probe reading project secrets', tool: true })
class ProbeSecretAction extends ServerAction<ICanaryProbeInput, ICanaryProbeResult> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ expectedSecret: builder.string().min(1).max(200) }).strict();
  }

  async action({ input }: IServerActionPayload<ICanaryProbeInput>): Promise<ICanaryProbeResult> {
    const sealed = await this.secrets.get('CANARY_SECRET');
    const plain = await this.secrets.get('CANARY_PLAIN');
    return {
      ok: true,
      secretMatches: sealed === input.expectedSecret,
      plainValue: plain,
    };
  }
}

export default defineServerSide({ services: [ProbeSecretAction] });
`;

  const componentTsx = `import { defineComponentSide } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { probeSecretToken } from './canaryProbeCommon';

const EXPECTED_SECRET = ${JSON.stringify(expectedSecret)};

export default defineComponentSide({
  Component() {
    const probe = useServerAction({
      token: probeSecretToken,
      input: { expectedSecret: EXPECTED_SECRET },
      start: EServerActionStart.START_FROM_CLIENT,
    });
    const state = probe.isSuccess() ? 'ok' : probe.isError() ? 'error' : 'loading';
    const secretMatch = probe.isSuccess() ? String(probe.serverData.secretMatches) : 'pending';
    const plainValue = probe.isSuccess() ? (probe.serverData.plainValue ?? '') : '';
    return (
      <section
        data-test-id="canary-probe"
        data-probe-state={state}
        data-secret-match={secretMatch}
        data-plain={plainValue}
        style={{ padding: '16px', border: '1px solid #334155', borderRadius: '8px' }}
      >
        <h3>Canary Probe</h3>
        <p>{state === 'ok' ? \`secret=\${secretMatch} plain=\${plainValue}\` : state}</p>
      </section>
    );
  },
  defaultSettings() {
    return {};
  },
});
`;

  return {
    'tiles/canaryProbe/canaryProbeCommon.ts': commonTs,
    'tiles/canaryProbe/canaryProbe.server.ts': serverTs,
    'tiles/canaryProbe/canaryProbe.component.tsx': componentTsx,
  };
}

async function apiJson(url, token, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text.slice(0, 500) };
  }
  if (!res.ok) {
    throw new Error(`API ${init.method ?? 'GET'} ${url} failed with HTTP ${res.status}: ${JSON.stringify(parsed).slice(0, 800)}`);
  }
  return parsed;
}

/**
 * Push custom tile sources, run cloud typecheck/build (`check`), and `release` the project palette.
 */
export async function deployCanaryPalette(apiOrigin, token, { brand, expectedSecret }) {
  const base = `${apiOrigin}/v1/palettes/${encodeURIComponent(brand)}`;
  const initial = await apiJson(`${base}/sources`, token);
  const written = await apiJson(`${base}/sources`, token, {
    method: 'POST',
    body: JSON.stringify({
      base: initial.snapshot ?? null,
      write: canaryTileFiles(expectedSecret),
    }),
  });

  const checked = await apiJson(`${base}/check`, token, {
    method: 'POST',
    body: JSON.stringify({ snapshot: written.snapshot }),
  });
  if (checked?.ok === false) {
    throw new Error(`Palette check failed for ${brand}: ${JSON.stringify(checked).slice(0, 1000)}`);
  }

  const released = await apiJson(`${base}/release`, token, {
    method: 'POST',
    body: JSON.stringify({ snapshot: written.snapshot }),
  });
  if (released?.ok === false) {
    throw new Error(`Palette release failed for ${brand}: ${JSON.stringify(released).slice(0, 1000)}`);
  }
  return { snapshot: written.snapshot, released };
}

/**
 * Verify live MCP protocol (`initialize`, `tools/list`, `tools/call` -> `list_sites`) on api.mosetta.*.
 */
export async function verifyMcpSession(apiOrigin, token, expectedSubdomain) {
  const mcpUrl = `${apiOrigin}/mcp`;
  const rpc = async (id, method, params = {}) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`MCP ${method} failed with HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    // MCP Streamable HTTP can return plain JSON or SSE `data: {...}` lines.
    if (text.trim().startsWith('{')) return JSON.parse(text);
    const dataLine = text.split('\n').filter((line) => line.startsWith('data:')).pop();
    if (!dataLine) throw new Error(`MCP ${method} returned unreadable body: ${text.slice(0, 400)}`);
    return JSON.parse(dataLine.slice(5).trim());
  };

  const init = await rpc(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'mosetta-e2e-canary', version: '0.0.1' },
  });
  if (init.error) throw new Error(`MCP initialize error: ${JSON.stringify(init.error)}`);

  const listedTools = await rpc(2, 'tools/list', {});
  const tools = listedTools?.result?.tools ?? [];
  if (!Array.isArray(tools) || tools.length < 10) {
    throw new Error(`MCP tools/list returned unexpectedly few tools: ${tools.length}`);
  }

  const sitesCall = await rpc(3, 'tools/call', { name: 'list_sites', arguments: {} });
  const payloadText = JSON.stringify(sitesCall?.result ?? {});
  if (!payloadText.includes(expectedSubdomain)) {
    throw new Error(`MCP list_sites did not include "${expectedSubdomain}": ${payloadText.slice(0, 600)}`);
  }
  return { toolCount: tools.length };
}
