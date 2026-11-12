// THE SERVICES A SITE TAKES, as the workbench sees them: palettes whose server runs at another site,
// connected by the site's owner (the host keeps the connections — capability `services`). One of them
// may be the workbench's ASSISTANT: its publisher says so (`workbench.assistant` — the action a turn of
// the conversation is), and the workbench asks it at this site's own address, where the host sends
// the turn on to the publisher. No name of any palette is known here.
import { useEffect, useState } from 'react';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';

/** a service the site takes, as its host lists it for the site's editors */
export interface ITakenService {
  readonly brand: string;
  readonly publisher: string;
  readonly version: string;
  /** the parts it plays in the workbench: the assistant's turn, dictation — each `<tile>.<action>` */
  readonly workbench?: { readonly assistant?: string; readonly transcribe?: string };
}

const ACTION_RE = /^([a-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9_]*)$/;

/** this site's own address of one of a service's actions, as a role of it names it — null: it plays no such part */
function roleRoute(service: ITakenService, role: 'assistant' | 'transcribe'): string | null {
  const named = ACTION_RE.exec(service.workbench?.[role] ?? '');
  if (!named || !/^[a-z][a-z0-9-]*$/.test(service.brand) || !/^\d+\.\d+\.\d+$/.test(service.version)) return null;
  return serverActionRoute(fullServerTileId({ namespace: service.brand, name: named[1], version: service.version }), named[2]);
}

/** where a turn of the assistant a service is gets asked — this site's own address of its action; null — it is none */
export const assistantTurnOf = (service: ITakenService): string | null => roleRoute(service, 'assistant');

/** where a service writes dictation out — null: none of the services does */
export function serviceTranscribeOf(services: readonly ITakenService[]): string | null {
  for (const service of services) {
    const route = roleRoute(service, 'transcribe');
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

/** dictation written out by a service's action: the recording sent as base64, the words back */
export function transcribeByAction(route: string, fetchImpl: typeof fetch = fetch): (audio: Blob) => Promise<string> {
  return async (audio) => {
    const res = await fetchImpl(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio: await base64Of(audio) }) });
    const body = (await res.json().catch(() => null)) as { text?: unknown; error?: { message?: string } } | null;
    if (!res.ok || typeof body?.text !== 'string') throw new Error(body?.error?.message ?? `the service answered ${res.status}`);
    return body.text;
  };
}

/** the services the site takes, read once the host says where — none where it keeps none */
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

/** the assistant among the services the site takes: where its turn is asked — null: none of them is one */
export function serviceAssistantOf(services: readonly ITakenService[]): string | null {
  for (const service of services) {
    const turn = assistantTurnOf(service);
    if (turn) return turn;
  }
  return null;
}
