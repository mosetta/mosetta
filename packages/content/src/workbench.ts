// THE PARTS A PALETTE PLAYS FOR A SITE'S WORKBENCH. A palette may be more than blocks: it may be the
// workbench's assistant, write dictation out, give the site's connector tools of its own, draw the
// site's icon — it says so itself (`workbench` in its package.json#mosetta), each part an action of its
// own, `<tile>.<action>`, whichever way a site connects it: as code, or as a service whose server
// runs at its publisher. The workbench asks the action at the site's own address either
// way; no name of any palette is known to it, and no host plays any of these parts.

/** the parts, by name */
export const WORKBENCH_ROLES = [
  /** a turn of the workbench's assistant: a stream of events */
  'assistant',
  /** dictation written out: the recording (base64) in, `{text, language}` out */
  'transcribe',
  /** page strings translated into another language: `ITranslateRequest` in, `ITranslateResponse` out */
  'translate',
  /**
   * the palette's own tools for the site's connector (MCP): nothing asked — `{instructions?, tools}`;
   * `{call: {name, args}}` — `{result}`, the tool's answer as MCP carries it (words, pictures)
   */
  'tools',
  /** the site's icon drawn by a model and set: `{icon}` — its address */
  'icon',
] as const;

export type TWorkbenchRole = (typeof WORKBENCH_ROLES)[number];

/** the parts a palette plays, each the action that plays it: `<tile>.<action>` */
export type TWorkbenchRoles = Partial<Readonly<Record<TWorkbenchRole, string>>>;

/** an action of a palette as a part names it: `<tile>.<action>` */
export const WORKBENCH_ACTION_RE = /^[a-z][a-zA-Z0-9-]*(?:\/[a-z][a-zA-Z0-9-]*)*\.[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** the parts a word names — the known ones, each a well-formed action; null: none */
export function workbenchRolesOf(raw: unknown): TWorkbenchRoles | null {
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const roles = Object.fromEntries(WORKBENCH_ROLES.flatMap((role) => {
    const named = given[role];
    return typeof named === 'string' && WORKBENCH_ACTION_RE.test(named) ? [[role, named]] : [];
  }));
  return Object.keys(roles).length ? roles : null;
}
