// What the shell knows about the PROJECT and the PERSON: the platform's Worker describes the
// project at /__mosetta__/project (its host, the origin the public sees it under, its published
// routes, who is signed in). A dev server has no such door — the shell then knows the host from
// the address bar alone, and nobody is signed in.
import { useEffect, useState } from 'react';

export const PROJECT_INFO_PATH = '/__mosetta__/project';

export interface IProjectInfo {
  readonly host: string;
  /** the public origin the project is served under (a client's own domain), or null */
  readonly publicOrigin: string | null;
  /** the published routes */
  readonly pages: readonly { readonly pattern: string; readonly name: string; readonly rev: number }[];
  readonly signedIn: { readonly via: string; readonly login: string } | null;
  /** the platform's sign-in service — where signing out happens; null on a dev server */
  readonly authOrigin: string | null;
  /** the platform's own site (the projects list) — the way back from a project; null on a dev server */
  readonly platformOrigin: string | null;
  /** the distributions the project disconnected (by namespace) — the editor offers them no more */
  readonly disabledDistributions: readonly string[];
  /** the platform's assistant is there for this site (`/__mosetta__/assistant`) */
  readonly assistant: boolean;
  /** the platform writes dictation out (`/__mosetta__/transcribe`) */
  readonly transcription: boolean;
  /** the description came from the platform (false: made up from the address bar) */
  readonly described: boolean;
  /** the project's icon (an image address), null — none: its mosaic stands in */
  readonly icon: string | null;
}

/** the project's icon changed in this tab — every face of the project shown follows */
export const PROJECT_ICON_EVENT = 'mosetta:project-icon';

export function announceProjectIcon(icon: string | null): void {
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
  platformOrigin: null,
  disabledDistributions: [],
  assistant: false,
  transcription: false,
  described: false,
  icon: null,
});

/** the description, asked once; until it arrives — and where there is none — the address bar's */
export function useProjectInfo(): IProjectInfo {
  const [info, setInfo] = useState<IProjectInfo>(fromLocation);
  useEffect(() => {
    let alive = true;
    fetch(PROJECT_INFO_PATH, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (!alive || !res.ok) return;
        const body = (await res.json()) as Partial<IProjectInfo>;
        if (!alive || typeof body.host !== 'string') return;
        setInfo({
          host: body.host,
          publicOrigin: typeof body.publicOrigin === 'string' ? body.publicOrigin : null,
          pages: Array.isArray(body.pages) ? body.pages : [],
          signedIn: body.signedIn && typeof body.signedIn.login === 'string' ? body.signedIn : null,
          authOrigin: typeof body.authOrigin === 'string' ? body.authOrigin : null,
          platformOrigin: typeof body.platformOrigin === 'string' ? body.platformOrigin : null,
          disabledDistributions: Array.isArray(body.disabledDistributions) ? body.disabledDistributions.filter((n): n is string => typeof n === 'string') : [],
          assistant: body.assistant === true,
          transcription: body.transcription === true,
          described: true,
          icon: typeof body.icon === 'string' ? body.icon : null,
        });
      })
      .catch(() => undefined); // no platform behind this host: the address bar's words stand
    const changed = (event: Event) => setInfo((was) => ({ ...was, icon: (event as CustomEvent<string | null>).detail ?? null }));
    window.addEventListener(PROJECT_ICON_EVENT, changed);
    return () => {
      alive = false;
      window.removeEventListener(PROJECT_ICON_EVENT, changed);
    };
  }, []);
  return info;
}
