// The form of an assistant's connector (`mcp.server.ts`) on an address of the site — the tile's
// `Endpoint`: the name the assistant shows it by, what the assistant is told, who may come in, and
// which of the tools the site's palettes and its host offer it serves (all of them unless some are
// picked).
import { useEffect, useMemo, useState } from 'react';
import { defineEditorSide, useEditorEndpoint, useSettingsDraft } from '@mosetta/react';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { HOST_TOOL_PREFIX, toolIdOf } from '@mosetta/server-action/mcp';
import type { IMcpTool, IOfferingModule } from '@mosetta/server-action/mcp';
import { Composer } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import type { IMcpSettings } from './mcpCommon';
import './mcp.editor.css';

interface IToolOffered {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
}

/** the tools the site's palettes offer, by palette — what the connector may serve */
function useToolsOffered(): Map<string, IToolOffered[]> | null {
  const [modules, setModules] = useState<readonly IOfferingModule[] | null>(null);
  useEffect(() => {
    let live = true;
    void fetch('/api/server-action/', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(async (res) => (res.ok ? (await res.json() as { modules?: IOfferingModule[] }).modules ?? [] : []))
      .catch(() => [])
      .then((found) => live && setModules(found));
    return () => {
      live = false;
    };
  }, []);
  return useMemo(() => {
    if (!modules) return null;
    const byPalette = new Map<string, IToolOffered[]>();
    for (const { module, actions } of modules) {
      for (const action of actions) {
        if (!action.tool) continue;
        const id = toolIdOf(module, action.name);
        const palette = id.split('/')[0];
        byPalette.set(palette, [...byPalette.get(palette) ?? [], { id, name: action.tool, description: action.description, readOnly: action.readOnly === true }]);
      }
    }
    return byPalette;
  }, [modules]);
}

/** the host's own tools for the site (previews, pictures of pages, code, notes), where it declares them — none where it does not */
function useHostTools(): readonly IMcpTool[] | null {
  const [tools, setTools] = useState<readonly IMcpTool[] | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const info = await fetch(PROJECT_INFO_PATH, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
      const path = info.ok ? hostCapabilitiesOf(((await info.json()) as { capabilities?: unknown }).capabilities).tools : undefined;
      if (!path) return [];
      const res = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      return res.ok ? ((await res.json()) as { result?: { tools?: IMcpTool[] } }).result?.tools ?? [] : [];
    })()
      .catch(() => [])
      .then((found) => live && setTools(found));
    return () => {
      live = false;
    };
  }, []);
  return tools;
}

/** the tools the connector may serve, by where they come from: each palette's, then the host's — a name a palette serves is the palette's */
function useToolsServed(): Map<string, IToolOffered[]> | null {
  const offered = useToolsOffered();
  const host = useHostTools();
  return useMemo(() => {
    if (!offered || !host) return null;
    const served = new Map(offered);
    const named = new Set([...offered.values()].flat().map((tool) => tool.name));
    const own = host.filter((tool) => !named.has(tool.name)).map((tool) => ({
      id: `${HOST_TOOL_PREFIX}${tool.name}`,
      name: tool.name,
      description: tool.description,
      readOnly: tool.annotations?.readOnlyHint === true,
    }));
    if (own.length) served.set('the host', own);
    return served;
  }, [offered, host]);
}

/** how an assistant is pointed at this connector — what the person pastes where */
function ConnectHint({ url }: { url: string }) {
  const name = new URL(url).hostname.split('.')[0] || 'site';
  return (
    <details className="mcp-form__connect"
             data-test-id="mcp-form-connect">
      <summary>How to connect an assistant</summary>
      <ol>
        <li><b>Claude</b> (claude.ai or the app): Settings → Connectors → Add custom connector, paste <code>{url}</code>. Claude opens this site to sign in; allow it.</li>
        <li><b>Claude Code</b>: <code>{`claude mcp add --transport http ${name} ${url}`}</code>, then <code>/mcp</code> to sign in.</li>
        <li>Any other MCP client: the address speaks MCP over HTTP and signs in with OAuth.</li>
      </ol>
    </details>
  );
}

function Endpoint() {
  const { draft, update } = useSettingsDraft<IMcpSettings>();
  const endpoint = useEditorEndpoint();
  const offered = useToolsServed();
  const only = draft.tools ?? null;
  const all = useMemo(() => [...(offered?.values() ?? [])].flat().map((t) => t.id), [offered]);
  return (
    <div className="mcp-form"
         data-test-id="mcp-form">
      {endpoint?.url ? <ConnectHint url={endpoint.url} /> : null}
      <label className="mcp-form__field">
        <span className="mcp-form__label">Name in the assistant</span>
        <input className="mcp-form__input"
               data-field="title"
               data-test-id="mcp-form-title"
               maxLength={80}
               placeholder={typeof window === 'undefined' ? '' : window.location.hostname}
               value={draft.title ?? ''}
               onChange={(e) => update({ title: e.target.value || undefined })} />
      </label>
      <div className="mcp-form__field">
        <span className="mcp-form__label">What the assistant is told about the site</span>
        <Composer size="roomy"
                  rows={3}
                  maxHeight={200}
                  maxLength={4000}
                  testId="mcp-form-instructions"
                  placeholder="Optional: what the site is, what to be careful with"
                  value={draft.instructions ?? ''}
                  onChange={(next) => update({ instructions: next || undefined })} />
      </div>
      <fieldset className="mcp-form__field">
        <legend className="mcp-form__label">Who may connect</legend>
        <label className="mcp-form__choice">
          <input type="radio"
                 name="mcp-sign-in"
                 checked={draft.signIn !== 'optional'}
                 onChange={() => update({ signIn: undefined })} />
          <span>Whoever signs in to the site — each tool still decides what that person may do</span>
        </label>
        <label className="mcp-form__choice">
          <input type="radio"
                 name="mcp-sign-in"
                 checked={draft.signIn === 'optional'}
                 onChange={() => update({ signIn: 'optional' })} />
          <span>Anybody — for tools open to everyone</span>
        </label>
      </fieldset>
      <fieldset className="mcp-form__field"
                data-test-id="mcp-form-tools">
        <legend className="mcp-form__label">Tools</legend>
        <label className="mcp-form__choice">
          <input type="radio"
                 name="mcp-tools"
                 data-test-id="mcp-form-tools-all"
                 checked={only === null}
                 onChange={() => update({ tools: undefined })} />
          <span>Every tool of the site's palettes and of its host — a palette connected later brings its own</span>
        </label>
        <label className="mcp-form__choice">
          <input type="radio"
                 name="mcp-tools"
                 data-test-id="mcp-form-tools-only"
                 checked={only !== null}
                 onChange={() => update({ tools: all })} />
          <span>Only these:</span>
        </label>
        {offered === null ? <span className="mcp-form__hint">Reading the site's tools…</span> : null}
        {offered !== null && !offered.size ? <span className="mcp-form__hint">Neither the site's palettes nor its host offer a tool yet.</span> : null}
        {[...(offered ?? new Map<string, IToolOffered[]>())].map(([palette, tools]) => (
          <div key={palette}
               className="mcp-form__group">
            <span className="mcp-form__palette">{palette}</span>
            {tools.map((tool) => (
              <label key={tool.id}
                     className="mcp-form__tool">
                <input type="checkbox"
                       data-test-id={`mcp-form-tool-${tool.name}`}
                       disabled={only === null}
                       checked={only === null || only.includes(tool.id)}
                       onChange={(e) => {
                         const next = new Set(only ?? all);
                         if (e.target.checked) next.add(tool.id);
                         else next.delete(tool.id);
                         update({ tools: [...next] });
                       }} />
                <span className="mcp-form__tool-name">{tool.name}</span>
                {tool.readOnly ? <span className="mcp-form__badge">reads</span> : null}
                <span className="mcp-form__tool-about">{tool.description}</span>
              </label>
            ))}
          </div>
        ))}
      </fieldset>
    </div>
  );
}

export default defineEditorSide({ Endpoint });
