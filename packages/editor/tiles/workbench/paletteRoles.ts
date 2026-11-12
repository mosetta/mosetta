// THE PARTS PALETTES PLAY IN THE WORKBENCH: a palette may be its ASSISTANT (the action a turn of the
// conversation is) and write DICTATION out — it says so itself (`workbench` in its mosetta.json),
// whichever way the site connects it. Two ways (ADR-0090), one address: the workbench asks the
// action at this site's own address either way — the site's server answers for a palette held as
// code, the host sends the call on to the publisher for one taken as a service (the host keeps
// those connections — capability `services`). No name of any palette is known here.
import { useEffect, useMemo, useState } from 'react';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';
import { useServerAction } from '@mosetta/react/server-action';
import { paletteRolesToken } from '../content/contentCommon';

export type TWorkbenchRole = 'assistant' | 'transcribe';

/** a palette the site is connected to, with the parts it plays in the workbench */
export interface IRolePalette {
  readonly brand: string;
  readonly version: string;
  /** the parts and the actions that play them: the assistant's turn, dictation — each `<tile>.<action>` */
  readonly workbench?: { readonly assistant?: string; readonly transcribe?: string };
}

/** a palette whose server runs at another site (a service the site takes), as the host lists it for the site's editors */
export interface ITakenService extends IRolePalette {
  readonly publisher: string;
}

const ACTION_RE = /^([a-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9_]*)$/;

/** this site's own address of the action that plays a part for a palette — null: it plays no such part */
function roleRoute(palette: IRolePalette, role: TWorkbenchRole): string | null {
  const named = ACTION_RE.exec(palette.workbench?.[role] ?? '');
  if (!named || !/^[a-z][a-z0-9-]*$/.test(palette.brand) || !/^\d+\.\d+\.\d+$/.test(palette.version)) return null;
  return serverActionRoute(fullServerTileId({ namespace: palette.brand, name: named[1], version: palette.version }), named[2]);
}

/** where a part is played: the first of the palettes that plays it — null: none does */
export function roleRouteOf(palettes: readonly IRolePalette[], role: TWorkbenchRole): string | null {
  for (const palette of palettes) {
    const route = roleRoute(palette, role);
    if (route) return route;
  }
  return null;
}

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

/**
 * The palettes the site holds as code that play a part: what its catalog says (the newest version
 * of each), less the ones it switched off and the ones whose server runs elsewhere — those play
 * their parts as services.
 */
export function heldRolePalettes(
  catalog: readonly { palette: string; version: string; workbench: IRolePalette['workbench'] }[],
  disabled: readonly string[],
  taken: readonly ITakenService[],
): IRolePalette[] {
  return catalog
    .filter((p) => !disabled.includes(p.palette) && !taken.some((t) => t.brand === p.palette))
    .map((p) => ({ brand: p.palette, version: p.version, workbench: p.workbench }));
}

const NONE: readonly IRolePalette[] = [];

/** the palettes held as code that play a part in the workbench, as the site's catalog says — none until it answers */
export function useHeldRolePalettes(disabled: readonly string[], taken: readonly ITakenService[]): readonly IRolePalette[] {
  const asked = useServerAction({ token: paletteRolesToken, input: {} });
  const catalog = asked.isSuccess() && asked.serverData.ok ? asked.serverData.palettes : null;
  return useMemo(() => (catalog ? heldRolePalettes(catalog, disabled, taken) : NONE), [catalog, disabled, taken]);
}
