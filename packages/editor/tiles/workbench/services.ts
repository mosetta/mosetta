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
  readonly workbench?: { readonly assistant?: string };
}

const ACTION_RE = /^([a-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9_]*)$/;

/** where a turn of the assistant a service is gets asked — this site's own address of its action; null — it is none */
export function assistantTurnOf(service: ITakenService): string | null {
  const named = ACTION_RE.exec(service.workbench?.assistant ?? '');
  if (!named || !/^[a-z][a-z0-9-]*$/.test(service.brand) || !/^\d+\.\d+\.\d+$/.test(service.version)) return null;
  return serverActionRoute(fullServerTileId({ namespace: service.brand, name: named[1], version: service.version }), named[2]);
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
