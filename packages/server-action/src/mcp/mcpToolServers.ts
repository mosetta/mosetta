import { Errors } from '@mosetta/core';
import { serverActionRoute } from '../core/core';
import type { IDescribedAction, IDescribedHandler, ISiteOfCall } from '../core/core';
import { ServerActionInvariantError } from '../errors';
import { isPlainObject, textResult } from './mcpProtocol';
import type { IMcpServer, IMcpTool, IMcpToolResult } from './mcpProtocol';

/** a module of the site with what it offers, as the site lists it (`GET /api/server-action/`) */
export interface IOfferingModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
  readonly handlers: readonly IDescribedHandler[];
}

/** a module's palette and name, read off its full id: `_ns_shop_t_server_n_orders_v_1_2_0` */
export function moduleParts(module: string): { palette: string; name: string } {
  const parts = /^_ns_(.+?)_t_server_n_(.+?)_v_.+$/.exec(module);
  return parts ? { palette: parts[1], name: parts[2] } : { palette: '', name: module };
}

/** the id of a tool a palette serves by its `tools` action (not an action of its own): `<palette>/<name>` */
export const paletteToolIdOf = (palette: string, name: string): string => `${palette}/${name}`;

/** a tool's id that stays through the palette's releases: `<palette>/<module>.<action>` */
export const toolIdOf = (module: string, action: string): string => {
  const { palette, name } = moduleParts(module);
  return `${palette}/${name}.${action}`;
};

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

const toolNameOf = (wanted: string): string => {
  const cleaned = wanted.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return TOOL_NAME_RE.test(cleaned) ? cleaned : 'tool';
};

/** an action of the site served as a tool */
export interface ISiteTool extends IMcpTool {
  readonly module: string;
  readonly action: string;
  /** the action takes no object: the tool's one argument `input` is what it takes */
  readonly wrapped: boolean;
}

/** the tools the site's modules offer — every one, or those `only` names (tool ids); each name once */
export function toolsOfOffers(modules: readonly IOfferingModule[], only?: readonly string[] | null): ISiteTool[] {
  const wanted = only?.length ? new Set(only) : null;
  const taken = new Set<string>();
  const tools: ISiteTool[] = [];
  for (const { module, actions } of modules) {
    for (const action of actions) {
      if (!action.tool || (wanted && !wanted.has(toolIdOf(module, action.name)))) continue;
      let name = toolNameOf(action.tool);
      for (let n = 2; taken.has(name); n++) name = toolNameOf(`${action.tool}_${n}`);
      taken.add(name);
      const wrapped = action.input.type !== 'object';
      tools.push({
        name,
        description: action.description || `${action.name} (${moduleParts(module).palette})`,
        inputSchema: wrapped ? { type: 'object', properties: { input: action.input }, required: ['input'] } : action.input,
        ...(action.readOnly ? { annotations: { readOnlyHint: true } } : {}),
        module,
        action: action.name,
        wrapped,
      });
    }
  }
  return tools;
}

/** an action's answer as a tool's result: its JSON for the model to read; a refusal or a failure said as one */
export async function resultOfAction(response: Response): Promise<IMcpToolResult> {
  const text = await response.text();
  if (response.ok) {
    let said: unknown;
    try {
      said = JSON.parse(text);
    } catch {
      // fallback: non-JSON 2xx response is returned as plain text
      return textResult(text);
    }
    return textResult(JSON.stringify(said, null, 2), isPlainObject(said) && said.ok === false);
  }
  let said = text;
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown; issues?: unknown } }).error;
    if (error) said = [error.code, error.message, error.issues ? JSON.stringify(error.issues) : null].filter(Boolean).join(': ');
  } catch {
    // fallback: non-JSON refusal body is surfaced verbatim
  }
  const why = response.status === 401 ? 'sign in first — ' : response.status === 403 ? 'this person may not — ' : '';
  return textResult(`${why}${said || `the action answered ${response.status}`}`, true);
}

export interface ISiteToolsOptions {
  readonly name: string;
  readonly instructions?: string;
  /** the tools to serve, by id (`<palette>/<module>.<action>`); none — every tool the site offers */
  readonly only?: readonly string[] | null;
}

/** MCP server exposing a site's tool-enabled server actions through its request-bound `ISiteOfCall`. */
export class SiteActionToolsServer implements IMcpServer {
  readonly name: string;

  readonly instructions?: string;

  private listed: Promise<ISiteTool[]> | null = null;

  constructor(private readonly site: ISiteOfCall, private readonly options: ISiteToolsOptions) {
    this.name = options.name;
    this.instructions = options.instructions;
  }

  private loadTools(): Promise<ISiteTool[]> {
    return (this.listed ??= (async () => {
      const res = await this.site.fetch('/api/server-action/', { headers: { accept: 'application/json' } });
      if (!res.ok) {
        throw new ServerActionInvariantError('MCP_SITE_TOOLS_LIST_FAILED', `the site did not list its tools (${res.status})`, {
          status: res.status,
          exposure: 'public',
        });
      }
      const { modules } = await res.json() as { modules?: IOfferingModule[] };
      return toolsOfOffers(modules ?? [], this.options.only);
    })());
  }

  async tools(): Promise<readonly IMcpTool[]> {
    return (await this.loadTools()).map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      ...(annotations ? { annotations } : {}),
    }));
  }

  async call(name: string, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult> {
    const tool = (await this.loadTools()).find((t) => t.name === name)!;
    const res = await this.site.fetch(serverActionRoute(tool.module, tool.action), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tool.wrapped ? args.input : args),
    });
    return resultOfAction(res);
  }
}

/** @deprecated Use new SiteActionToolsServer(...) instead. */
export function siteActionTools(site: ISiteOfCall, options: ISiteToolsOptions): IMcpServer {
  return new SiteActionToolsServer(site, options);
}

export interface IActionToolsOptions {
  readonly name: string;
  /** the tools served, by name; none — every one the action lists */
  readonly only?: ReadonlySet<string> | null;
  readonly fetch?: typeof fetch;
}

interface IActionToolsAnswer {
  readonly instructions?: unknown;
  readonly tools?: unknown;
  readonly result?: unknown;
}

interface IListedActionTools {
  readonly instructions?: string;
  readonly tools: readonly IMcpTool[];
}

/** MCP server backed by a single palette `tools` action endpoint. */
export class ActionMcpToolsServer implements IMcpServer {
  readonly name: string;

  private readonly doFetch: typeof fetch;

  private listed: Promise<IListedActionTools> | null = null;

  constructor(private readonly url: string, private readonly options: IActionToolsOptions) {
    this.name = options.name;
    this.doFetch = options.fetch ?? fetch.bind(globalThis);
  }

  private async ask(input: unknown): Promise<IActionToolsAnswer> {
    const res = await this.doFetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const said = await res.json().catch(() => null) as { error?: { message?: unknown } } | null;
      throw new ServerActionInvariantError(
        'MCP_ACTION_TOOLS_FAILED',
        typeof said?.error?.message === 'string' ? said.error.message : `${this.options.name} answered ${res.status}`,
        { status: res.status, exposure: 'public' },
      );
    }
    return await res.json() as IActionToolsAnswer;
  }

  private list(): Promise<IListedActionTools> {
    return (this.listed ??= this.ask({})
      .then((said) => ({
        ...(typeof said.instructions === 'string' ? { instructions: said.instructions } : {}),
        tools: (Array.isArray(said.tools) ? said.tools as IMcpTool[] : []).filter((t) => isPlainObject(t)
          && typeof t.name === 'string'
          && typeof t.description === 'string'
          && isPlainObject(t.inputSchema)
          && (!this.options.only || this.options.only.has(t.name))),
      }))
      .catch(() => ({ tools: [] })));
  }

  readonly instructions = async (): Promise<string | undefined> => {
    const { instructions, tools } = await this.list();
    return tools.length ? instructions : undefined;
  };

  async tools(): Promise<readonly IMcpTool[]> {
    return (await this.list()).tools;
  }

  async call(name: string, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult> {
    try {
      const { result } = await this.ask({ call: { name, args } });
      return isPlainObject(result) && Array.isArray(result.content)
        ? result as unknown as IMcpToolResult
        : textResult(`${name} gave no answer`, true);
    } catch (caught) {
      return textResult(`${name}: ${Errors.toError(caught).message}`, true);
    }
  }
}

/** @deprecated Use new ActionMcpToolsServer(...) instead. */
export function actionMcpTools(url: string, options: IActionToolsOptions): IMcpServer {
  return new ActionMcpToolsServer(url, options);
}

/** Composes multiple `IMcpServer` instances into one, resolving tools by first match. */
export class JoinedMcpServer implements IMcpServer {
  private joined: Promise<IMcpTool[]> | null = null;

  constructor(
    readonly name: string,
    private readonly servers: readonly IMcpServer[],
    private readonly extraInstructions?: string,
  ) {}

  private async serverOf(tool: string): Promise<IMcpServer | null> {
    for (const server of this.servers) {
      if (server.has ? await server.has(tool) : (await server.tools()).some((t) => t.name === tool)) return server;
    }
    return null;
  }

  readonly instructions = async (): Promise<string | undefined> => {
    const said = await Promise.all(this.servers.map((server) => (typeof server.instructions === 'function' ? server.instructions() : Promise.resolve(server.instructions))));
    const parts = [...said, this.extraInstructions].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
    return parts.length ? parts.join('\n\n') : undefined;
  };

  tools(): Promise<readonly IMcpTool[]> {
    return (this.joined ??= (async () => {
      const lists = await Promise.all(this.servers.map((server) => server.tools()));
      const named = new Set<string>();
      return lists.flat().filter((tool) => !named.has(tool.name) && Boolean(named.add(tool.name)));
    })());
  }

  async has(tool: string): Promise<boolean> {
    return (await this.serverOf(tool)) !== null;
  }

  async call(tool: string, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult> {
    const server = await this.serverOf(tool);
    if (!server) return textResult(`no tool ${tool} here`, true);
    return server.call(tool, args);
  }
}

/** @deprecated Use new JoinedMcpServer(...) instead. */
export function joinedMcpServers(name: string, servers: readonly IMcpServer[], instructions?: string): IMcpServer {
  return new JoinedMcpServer(name, servers, instructions);
}
