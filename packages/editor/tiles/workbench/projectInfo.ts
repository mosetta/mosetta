// What the shell knows about the PROJECT and the PERSON: the host describes the project at
// /__mosetta__/project (its host, the origin the public sees it under, its published routes, who
// is signed in) and itself (`capabilities`).
import { useEffect, useState } from 'react';
import { useIsPreviewMode } from '@mosetta/react';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import type { THostCapabilities, THostCapability } from '@mosetta/content/host';

export { PROJECT_INFO_PATH };

export interface IProjectAllowanceSummary {
  readonly projectId: string;
  readonly permission: string;
  readonly scopeId: string;
}

export interface IProjectInfo {
  readonly host: string;
  readonly publicOrigin: string | null;
  readonly domainsOrigin?: string | null;
  readonly pages: readonly { readonly pattern: string; readonly name: string; readonly rev: number }[];
  readonly signedIn: { readonly via: string; readonly login: string } | null;
  readonly may?: readonly IProjectAllowanceSummary[] | null;
  readonly authOrigin: string | null;
  readonly accountUrl?: string | null;
  readonly platformOrigin: string | null;
  readonly disabledDistributions: readonly string[];
  readonly capabilities: THostCapabilities;
  readonly described: boolean;
  readonly icon: string | null;
}

function parseAllowances(raw: unknown): readonly IProjectAllowanceSummary[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter((item): item is IProjectAllowanceSummary => (
    typeof item === 'object' && item !== null
    && typeof (item as { projectId?: unknown }).projectId === 'string'
    && typeof (item as { permission?: unknown }).permission === 'string'
    && typeof (item as { scopeId?: unknown }).scopeId === 'string'
  ));
}

const PAGES_CHANGED = 'mosetta:project-pages-changed';
const PROJECT_INFO_SYMBOL = Symbol.for('mosetta.workbench.projectInfo');
type TProjectInfoHolder = { described: Promise<IProjectInfo | null> | null };

/** the project's icon changed in this tab — every face of the project shown follows */
export const PROJECT_ICON_EVENT = 'mosetta:project-icon';

/** Cross-bundle cache for the host's `/__mosetta__/project` description and live icon updates. */
export class ProjectInfoStore {
  private static holder(): TProjectInfoHolder {
    const host = globalThis as Record<symbol, TProjectInfoHolder | undefined>;
    let holder = host[PROJECT_INFO_SYMBOL];
    if (!holder) {
      holder = { described: null };
      host[PROJECT_INFO_SYMBOL] = holder;
    }
    return holder;
  }

  static fromLocation(): IProjectInfo {
    return {
      host: typeof window === 'undefined' ? '' : window.location.host,
      publicOrigin: null,
      pages: [],
      signedIn: null,
      may: null,
      authOrigin: null,
      accountUrl: null,
      platformOrigin: null,
      disabledDistributions: [],
      capabilities: {},
      described: false,
      icon: null,
    };
  }

  static announceIcon(icon: string | null): void {
    const holder = ProjectInfoStore.holder();
    holder.described = holder.described?.then((found) => (found ? { ...found, icon } : found)) ?? null;
    window.dispatchEvent(new CustomEvent(PROJECT_ICON_EVENT, { detail: icon }));
    const link = document.head.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link && icon) link.href = icon;
  }

  static describe(fetchImpl: typeof fetch = fetch): Promise<IProjectInfo | null> {
    const holder = ProjectInfoStore.holder();
    holder.described ??= fetchImpl(PROJECT_INFO_PATH, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (!res.ok) return null;
        const body = (await res.json()) as Partial<IProjectInfo> & { capabilities?: unknown };
        if (typeof body.host !== 'string') return null;
        return {
          host: body.host,
          publicOrigin: typeof body.publicOrigin === 'string' ? body.publicOrigin : null,
          domainsOrigin: typeof body.domainsOrigin === 'string' ? body.domainsOrigin : null,
          pages: Array.isArray(body.pages) ? body.pages : [],
          signedIn: body.signedIn && typeof body.signedIn.login === 'string' ? body.signedIn : null,
          may: parseAllowances(body.may),
          authOrigin: typeof body.authOrigin === 'string' ? body.authOrigin : null,
          accountUrl: typeof body.accountUrl === 'string' ? body.accountUrl : null,
          platformOrigin: typeof body.platformOrigin === 'string' ? body.platformOrigin : null,
          disabledDistributions: Array.isArray(body.disabledDistributions) ? body.disabledDistributions.filter((n): n is string => typeof n === 'string') : [],
          capabilities: hostCapabilitiesOf(body.capabilities),
          described: true,
          icon: typeof body.icon === 'string' ? body.icon : null,
        };
      })
      .catch(() => null);
    return holder.described;
  }

  /** Share one refresh after publishing new managed routes across the mounted shell and panels. */
  static pagesChanged(): void {
    ProjectInfoStore.reset();
    window.dispatchEvent(new Event(PAGES_CHANGED));
  }

  /** Pre-seeds an offline null description so embedded sandboxes make zero `/__mosetta__/project` requests. */
  static setOffline(): void {
    ProjectInfoStore.holder().described = Promise.resolve(null);
  }

  /** Clears the cached host description promise (primarily for tests). */
  static reset(): void {
    ProjectInfoStore.holder().described = null;
  }
}

/** Static preview metadata returned when rendering editor tiles in preview mode without host fetches. */
export const PREVIEW_PROJECT_INFO: IProjectInfo = {
  host: 'preview.mosetta.dev',
  publicOrigin: 'https://preview.mosetta.dev',
  domainsOrigin: 'https://preview.mosetta.dev',
  pages: [
    { pattern: '/', name: 'home', rev: 3 },
    { pattern: '/pricing', name: 'pricing', rev: 2 },
    { pattern: '/docs/{...slug}', name: 'docs', rev: 1 },
  ],
  signedIn: { login: 'preview@mosetta.dev', via: 'preview' },
  may: [
    { projectId: 'preview-project', permission: 'pages:write', scopeId: 'common' },
    { projectId: 'preview-project', permission: 'telemetry:read', scopeId: 'common' },
  ],
  authOrigin: null,
  accountUrl: null,
  platformOrigin: null,
  disabledDistributions: [],
  capabilities: {
    media: '/__mosetta__/media',
    palettes: '/__mosetta__/palettes',
    secrets: '/__mosetta__/secrets',
    scopes: '/__mosetta__/scopes',
    members: '/__mosetta__/members',
    telemetry: '/__mosetta__/telemetry',
  },
  described: true,
  icon: null,
};

/** the description, asked once; until it arrives — and where there is none — the address bar's */
export function useProjectInfo(): IProjectInfo {
  const preview = useIsPreviewMode();
  const [info, setInfo] = useState<IProjectInfo>(() => (preview ? PREVIEW_PROJECT_INFO : ProjectInfoStore.fromLocation()));
  useEffect(() => {
    if (preview) return undefined;
    let alive = true;
    let pending = 0;
    const refresh = (): void => {
      const current = ++pending;
      void ProjectInfoStore.describe().then((found) => {
        if (alive && current === pending && found) setInfo(found);
      });
    };
    refresh();
    window.addEventListener(PAGES_CHANGED, refresh);
    const changed = (event: Event): void => setInfo((was) => ({ ...was, icon: (event as CustomEvent<string | null>).detail ?? null }));
    window.addEventListener(PROJECT_ICON_EVENT, changed);
    return () => {
      alive = false;
      window.removeEventListener(PROJECT_ICON_EVENT, changed);
      window.removeEventListener(PAGES_CHANGED, refresh);
    };
  }, [preview]);
  return preview ? PREVIEW_PROJECT_INFO : info;
}

/** where the host answers for one of its capabilities: null — it keeps none (or has not said yet) */
export function useHostCapability(name: THostCapability): string | null {
  const preview = useIsPreviewMode();
  const [path, setPath] = useState<string | null>(() => (preview ? (PREVIEW_PROJECT_INFO.capabilities[name] ?? null) : null));
  useEffect(() => {
    if (preview) return undefined;
    let alive = true;
    void ProjectInfoStore.describe().then((found) => {
      if (alive) setPath(found?.capabilities[name] ?? null);
    });
    return () => {
      alive = false;
    };
  }, [name, preview]);
  return preview ? (PREVIEW_PROJECT_INFO.capabilities[name] ?? null) : path;
}

/** the host's description once it answered — `known` false until then; `info` null where there is none (a dev server) */
export function useHostDescription(): { readonly info: IProjectInfo | null; readonly known: boolean } {
  const preview = useIsPreviewMode();
  const [state, setState] = useState<{ info: IProjectInfo | null; known: boolean }>(() => (
    preview ? { info: PREVIEW_PROJECT_INFO, known: true } : { info: null, known: false }
  ));
  useEffect(() => {
    if (preview) return undefined;
    let alive = true;
    void ProjectInfoStore.describe().then((found) => {
      if (alive) setState({ info: found, known: true });
    });
    return () => {
      alive = false;
    };
  }, [preview]);
  return preview ? { info: PREVIEW_PROJECT_INFO, known: true } : state;
}

/** The host may collect events before the project has installed the Workbench application. */
export function telemetryEndpoint(project: IProjectInfo, base: string): string | undefined {
  const pattern = `${base === '/' ? '' : base}/telemetry`;
  return !project.disabledDistributions.includes('@mosetta/telemetry-app')
    && project.pages.some((page) => page.pattern === pattern) ? project.capabilities.telemetry : undefined;
}
