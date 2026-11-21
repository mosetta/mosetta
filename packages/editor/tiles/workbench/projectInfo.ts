// What the shell knows about the PROJECT and the PERSON: the host describes the project at
// /__mosetta__/project (its host, the origin the public sees it under, its published routes, who
// is signed in) and itself — what it keeps for the editor beyond the protocol's routes, and where
// (`capabilities`). The editor offers that and nothing else. A dev server has no such door — the
// shell then knows the host from the address bar alone, nobody is signed in, nothing is offered.
import { useEffect, useState } from 'react';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import type { THostCapabilities, THostCapability } from '@mosetta/content/host';

export { PROJECT_INFO_PATH };

export interface IProjectInfo {
  readonly host: string;
  /** the public origin the project is served under (a client's own domain), or null */
  readonly publicOrigin: string | null;
  /** the published routes */
  readonly pages: readonly { readonly pattern: string; readonly name: string; readonly rev: number }[];
  readonly signedIn: { readonly via: string; readonly login: string } | null;
  /** the platform's sign-in service — where signing out happens; null on a dev server */
  readonly authOrigin: string | null;
  readonly accountUrl?: string | null;
  /** the platform's own site (the projects list) — the way back from a project; null on a dev server */
  readonly platformOrigin: string | null;
  /** the distributions the project disconnected (by namespace) — the editor offers them no more */
  readonly disabledDistributions: readonly string[];
  /** what the host keeps for the editor, by name → where it answers; nothing declared — nothing offered */
  readonly capabilities: THostCapabilities;
  /** the description came from the platform (false: made up from the address bar) */
  readonly described: boolean;
  /** the project's icon (an image address), null — none: its mosaic stands in */
  readonly icon: string | null;
}

// asked once a page across separate tile bundles: the shell, Home and the palettes all read the same answer
const PROJECT_INFO_SYMBOL = Symbol.for('mosetta.workbench.projectInfo');
type TProjectInfoHolder = { described: Promise<IProjectInfo | null> | null };
function projectInfoHolder(): TProjectInfoHolder {
  const host = globalThis as Record<symbol, TProjectInfoHolder | undefined>;
  let holder = host[PROJECT_INFO_SYMBOL];
  if (!holder) {
    holder = { described: null };
    host[PROJECT_INFO_SYMBOL] = holder;
  }
  return holder;
}

/** the project's icon changed in this tab — every face of the project shown follows */
export const PROJECT_ICON_EVENT = 'mosetta:project-icon';

export function announceProjectIcon(icon: string | null): void {
  // the description kept for this page follows: a view mounted later shows the new icon too
  const holder = projectInfoHolder();
  holder.described = holder.described?.then((found) => (found ? { ...found, icon } : found)) ?? null;
  window.dispatchEvent(new CustomEvent(PROJECT_ICON_EVENT, { detail: icon }));
  // the tab's own icon follows at once, as the next page load would show it
  const link = document.head.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link && icon) link.href = icon;
}

const fromLocation = (): IProjectInfo => ({
  host: typeof window === 'undefined' ? '' : window.location.host,
  publicOrigin: null,
  pages: [],
  signedIn: null,
  authOrigin: null,
  accountUrl: null,
  platformOrigin: null,
  disabledDistributions: [],
  capabilities: {},
  described: false,
  icon: null,
});

function describedHost(): Promise<IProjectInfo | null> {
  const holder = projectInfoHolder();
  holder.described ??= fetch(PROJECT_INFO_PATH, { headers: { accept: 'application/json' } })
    .then(async (res) => {
      if (!res.ok) return null;
      const body = (await res.json()) as Partial<IProjectInfo> & { capabilities?: unknown };
      if (typeof body.host !== 'string') return null;
      const capabilities = hostCapabilitiesOf(body.capabilities);
      return {
        host: body.host,
        publicOrigin: typeof body.publicOrigin === 'string' ? body.publicOrigin : null,
        pages: Array.isArray(body.pages) ? body.pages : [],
        signedIn: body.signedIn && typeof body.signedIn.login === 'string' ? body.signedIn : null,
        authOrigin: typeof body.authOrigin === 'string' ? body.authOrigin : null,
        accountUrl: typeof body.accountUrl === 'string' ? body.accountUrl : null,
        platformOrigin: typeof body.platformOrigin === 'string' ? body.platformOrigin : null,
        disabledDistributions: Array.isArray(body.disabledDistributions) ? body.disabledDistributions.filter((n): n is string => typeof n === 'string') : [],
        capabilities,
        described: true,
        icon: typeof body.icon === 'string' ? body.icon : null,
      };
    })
    .catch(() => null); // no description behind this host: the address bar's words stand
  return holder.described;
}

/** the description, asked once; until it arrives — and where there is none — the address bar's */
export function useProjectInfo(): IProjectInfo {
  const [info, setInfo] = useState<IProjectInfo>(fromLocation);
  useEffect(() => {
    let alive = true;
    void describedHost().then((found) => {
      if (alive && found) setInfo(found);
    });
    const changed = (event: Event) => setInfo((was) => ({ ...was, icon: (event as CustomEvent<string | null>).detail ?? null }));
    window.addEventListener(PROJECT_ICON_EVENT, changed);
    return () => {
      alive = false;
      window.removeEventListener(PROJECT_ICON_EVENT, changed);
    };
  }, []);
  return info;
}

/** where the host answers for one of its capabilities: null — it keeps none (or has not said yet) */
export function useHostCapability(name: THostCapability): string | null {
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void describedHost().then((found) => {
      if (alive) setPath(found?.capabilities[name] ?? null);
    });
    return () => {
      alive = false;
    };
  }, [name]);
  return path;
}

/** the host's description once it answered — `known` false until then; `info` null where there is none (a dev server) */
export function useHostDescription(): { readonly info: IProjectInfo | null; readonly known: boolean } {
  const [state, setState] = useState<{ info: IProjectInfo | null; known: boolean }>({ info: null, known: false });
  useEffect(() => {
    let alive = true;
    void describedHost().then((found) => {
      if (alive) setState({ info: found, known: true });
    });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}
