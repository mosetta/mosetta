// THE PARTS PALETTES PLAY IN THE WORKBENCH (@mosetta/content/workbench): a palette may be its
// ASSISTANT (the action a turn of the conversation is), write DICTATION out, DRAW THE SITE'S ICON —
// it says so itself (`workbench` in its mosetta.json), whichever way the site connects it. Two ways
// (ADR-0090), one address: the workbench asks the action at this site's own address either way —
// the site's server answers for a palette held as code, the host sends the call on to the publisher
// for one taken as a service (the host keeps those connections — capability `services`). No name of
// any palette is known here, and no host plays any of these parts. Where each is played is in
// content/roleRoutes.ts; here are the workbench's hooks and the calls themselves.
import { useEffect, useMemo, useState } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import type { TWorkbenchRole } from '@mosetta/content/workbench';
import { heldRolePalettes, roleRouteOf, roleRoutesOf } from '../content/roleRoutes';
import type { IRolePalette, ITakenService } from '../content/roleRoutes';
import { paletteRolesToken } from '../content/contentCommon';

export type { TWorkbenchRole };
export { heldRolePalettes, roleRouteOf, roleRoutesOf };
export type { IRolePalette, ITakenService };

/** what a recording becomes for an action: its bytes, base64 */
async function base64Of(audio: Blob): Promise<string> {
  const view = new Uint8Array(await audio.arrayBuffer());
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** dictation written out by a palette's action: the recording sent as base64, the words back */
export function transcribeByAction(route: string, fetchImpl: typeof fetch = fetch): (audio: Blob) => Promise<string> {
  return async (audio) => {
    const res = await fetchImpl(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio: await base64Of(audio) }) });
    const body = (await res.json().catch(() => null)) as { text?: unknown; error?: { message?: string } } | null;
    if (!res.ok || typeof body?.text !== 'string') throw new Error(body?.error?.message ?? `the palette answered ${res.status}`);
    return body.text;
  };
}

/** the palettes whose server runs at another site, read once the host says where — none where it keeps none */
export function useTakenServices(path: string | null): readonly ITakenService[] {
  const [services, setServices] = useState<readonly ITakenService[]>([]);
  useEffect(() => {
    if (!path) return undefined;
    let alive = true;
    void fetch(path, { headers: { accept: 'application/json' } })
      .then(async (res) => (res.ok ? ((await res.json()) as { services?: ITakenService[] }).services ?? [] : []))
      .catch(() => [])
      .then((found) => {
        if (alive) setServices(found);
      });
    return () => {
      alive = false;
    };
  }, [path]);
  return services;
}

const NONE: readonly IRolePalette[] = [];

/** the palettes held as code that play a part in the workbench, as the site's catalog says — none until it answers */
export function useHeldRolePalettes(disabled: readonly string[], taken: readonly ITakenService[]): readonly IRolePalette[] {
  const asked = useServerAction({ token: paletteRolesToken, input: {} });
  const catalog = asked.isSuccess() && asked.serverData.ok ? asked.serverData.palettes : null;
  return useMemo(() => (catalog ? heldRolePalettes(catalog, disabled, taken) : NONE), [catalog, disabled, taken]);
}

/**
 * The palettes that play parts for this site, in the order they are asked: the ones whose server
 * runs at another site first, then the ones the site holds as code. `roleRouteOf(…, part)` says
 * where a part is played.
 */
export function useRolePalettes(project: { readonly capabilities: { readonly services?: string }; readonly disabledDistributions: readonly string[] }): readonly IRolePalette[] {
  const services = useTakenServices(project.capabilities.services ?? null);
  const held = useHeldRolePalettes(project.disabledDistributions, services);
  return useMemo(() => [...services, ...held], [services, held]);
}

/** the site's icon drawn by a palette's action and set — its answer as the icon's own door gives it: `{icon}`, or `{error}` */
export const drawIconByAction = (route: string, fetchImpl: typeof fetch = fetch): Promise<Response> => fetchImpl(route, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: '{}',
});
