// The form of an assistant's connector (`mcp.server.ts`) on an address of the site — the tile's
// `Endpoint`: the name the assistant shows it by, what the assistant is told, who may come in, and
// which of the tools the site's palettes offer it serves (all of them unless some are picked) — their
// actions that offer themselves as tools, and the tools a palette serves of its own (the part
// `tools` it plays for the site: the assistant's).
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { defineEditorSide, useEditorEndpoint, useSettingsDraft } from '@mosetta/react/editor';
import { moduleParts, paletteToolIdOf, toolIdOf } from '@mosetta/server-action/mcp';
import type { IMcpTool, IOfferingModule } from '@mosetta/server-action/mcp';
import { Composer } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { useProjectInfo } from '../workbench/projectInfo';
import { roleRoutesOf, useHeldRolePalettes, useTakenServices } from '../workbench/paletteRoles';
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
    void fetch('/api/server-action/?mcp=1', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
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
        const palette = moduleParts(module).palette;
        byPalette.set(palette, [...byPalette.get(palette) ?? [], { id, name: action.tool, description: action.description, readOnly: action.readOnly === true }]);
      }
    }
    return byPalette;
  }, [modules]);
}

/** the tools palettes serve of their own (each by its `tools` action), by palette — none where no palette serves any */
function usePaletteTools(): Map<string, readonly IMcpTool[]> | null {
  const project = useProjectInfo();
  const services = useTakenServices(project.capabilities.services ?? null);
  const held = useHeldRolePalettes(project.disabledDistributions, services);
  const palettes = useMemo(() => roleRoutesOf([...services, ...held], 'tools'), [services, held]);
  const [tools, setTools] = useState<Map<string, readonly IMcpTool[]> | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all(palettes.map(async ({ brand, route }) => {
      const res = await fetch(route, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}' }).catch(() => null);
      const listed = res?.ok ? ((await res.json().catch(() => null)) as { tools?: IMcpTool[] } | null)?.tools ?? [] : [];
      return [brand, listed] as const;
    })).then((found) => live && setTools(new Map(found)));
    return () => {
      live = false;
    };
  }, [palettes]);
  return tools;
}

/** the tools the connector may serve, by the palette they come from: its actions, then the tools it serves of its own — a name once */
function useToolsServed(): Map<string, IToolOffered[]> | null {
  const offered = useToolsOffered();
  const theirs = usePaletteTools();
  return useMemo(() => {
    if (!offered || !theirs) return null;
    const served = new Map(offered);
    const named = new Set([...offered.values()].flat().map((tool) => tool.name));
    for (const [brand, tools] of theirs) {
      const own = tools.filter((tool) => !named.has(tool.name) && Boolean(named.add(tool.name))).map((tool) => ({
        id: paletteToolIdOf(brand, tool.name),
        name: tool.name,
        description: tool.description,
        readOnly: tool.annotations?.readOnlyHint === true,
      }));
      if (own.length) served.set(brand, [...served.get(brand) ?? [], ...own]);
    }
    return served;
  }, [offered, theirs]);
}

/** how an assistant is pointed at this connector — what the person pastes where */
function ConnectHint({ url }: { url: string }): ReactElement {
  const name = new URL(url).hostname.split('.')[0] || 'site';
  return (
    <details className="mcp-form__connect"
             data-test-id="mcp-form-connect">
      <summary>How to connect an assistant</summary>
      <ol>
        <li><b>Claude</b> (claude.ai or the app): Settings&nbsp;→ Connectors&nbsp;→ Add custom connector, paste <code>{url}</code>. Claude opens this site to sign in; allow it.</li>
        <li><b>Claude Code</b>: <code>{`claude mcp add --transport http ${name} ${url}`}</code>, then <code>/mcp</code> to sign in.</li>
        <li>Any other MCP client: the address speaks MCP over HTTP and signs in with OAuth.</li>
      </ol>
    </details>
  );
}

function SignInFieldset({ signIn, onChange }: { signIn: IMcpSettings['signIn']; onChange: (next: IMcpSettings['signIn']) => void }): ReactElement {
  return (
    <fieldset className="mcp-form__field">
      <legend className="mcp-form__label">Who may connect</legend>
      <label className="mcp-form__choice">
        <input type="radio"
               name="mcp-sign-in"
               checked={signIn !== 'optional'}
               onChange={() => onChange(undefined)} />
        <span>Whoever signs in to the site — each tool still decides what that person may do</span>
      </label>
      <label className="mcp-form__choice">
        <input type="radio"
               name="mcp-sign-in"
               checked={signIn === 'optional'}
               onChange={() => onChange('optional')} />
        <span>Anybody — for tools open to everyone</span>
      </label>
    </fieldset>
  );
}

function ToolsFieldset({ offered, only, all, onChange }: {
  offered: Map<string, IToolOffered[]> | null;
  only: readonly string[] | null;
  all: readonly string[];
  onChange: (next: readonly string[] | undefined) => void;
}): ReactElement {
  return (
    <fieldset className="mcp-form__field"
              data-test-id="mcp-form-tools">
      <legend className="mcp-form__label">Tools</legend>
      <label className="mcp-form__choice">
        <input type="radio"
               name="mcp-tools"
               data-test-id="mcp-form-tools-all"
               checked={only === null}
               onChange={() => onChange(undefined)} />
        <span>Every tool of the site&apos;s palettes — a palette connected later brings its own</span>
      </label>
      <label className="mcp-form__choice">
        <input type="radio"
               name="mcp-tools"
               data-test-id="mcp-form-tools-only"
               checked={only !== null}
               onChange={() => onChange([...all])} />
        <span>Only these:</span>
      </label>
      {offered === null ? <span className="mcp-form__hint">Reading the site&apos;s tools…</span> : null}
      {offered !== null && !offered.size ? <span className="mcp-form__hint">The site&apos;s palettes offer no tool yet.</span> : null}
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
                       onChange([...next]);
                     }} />
              <span className="mcp-form__tool-name">{tool.name}</span>
              {tool.readOnly ? <span className="mcp-form__badge">reads</span> : null}
              <span className="mcp-form__tool-about">{tool.description}</span>
            </label>
          ))}
        </div>
      ))}
    </fieldset>
  );
}

function Endpoint(): ReactElement {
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
      <SignInFieldset signIn={draft.signIn}
                      onChange={(signIn) => update({ signIn })} />
      <ToolsFieldset offered={offered}
                     only={only}
                     all={all}
                     onChange={(tools) => update({ tools })} />
    </div>
  );
}

export default defineEditorSide({ Endpoint });
