import { useEffect } from 'react';
import { useDiOptional } from '@mosetta/react';
import type { IBlueprint } from '@mosetta/core';
import type { TExtensionSlotMap } from '@mosetta/core/internal';
import { PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import type { PageManager } from '@mosetta/runtime/client';
import { ENTITY_BADGES_EXTENSION_POINT } from './entityBadges';

// Settings, the shell and entity rows may be separate tile bundles and open in different tabs.
const EXTENSIONS_CHANGED = 'mosetta:workbench-extensions-changed';

interface IExtensionChange {
  readonly palette: string;
  readonly enabled: boolean;
  readonly kind: 'slot' | 'point' | 'palette';
  readonly name?: string;
}

export function announceExtensionChange(change: IExtensionChange): void {
  window.dispatchEvent(new CustomEvent(EXTENSIONS_CHANGED, { detail: change }));
}

function removeGuests(manager: PageManager, change: IExtensionChange): void {
  const page = manager.getCurrentPage() as IBlueprint & { extensions?: TExtensionSlotMap };
  if (!page.extensions) return;
  const extensions = { ...page.extensions };
  let changed = false;
  for (const [name, entries] of Object.entries(extensions)) {
    if (change.kind === 'slot' && name !== change.name) continue;
    const kept = entries.filter((entry) => entry.palette !== change.palette);
    if (kept.length === entries.length) continue;
    extensions[name] = kept;
    changed = true;
  }
  if (changed) {
    const next = { ...page, extensions };
    manager.setCurrentPage(next);
  }
}

function openChannel(): BroadcastChannel | null {
  try {
    return window.BroadcastChannel ? new window.BroadcastChannel(EXTENSIONS_CHANGED) : null;
  } catch {
    // fallback: isolated browser contexts may allow only same-window updates.
    return null;
  }
}

export function useExtensionChanges(reloadBadges: () => void): void {
  const manager = useDiOptional(PAGE_MANAGER_TOKEN);
  useEffect(() => {
    const channel = openChannel();
    function refresh(change: IExtensionChange): void {
      if (!change?.palette) return;
      if (change.kind === 'palette' || change.name === ENTITY_BADGES_EXTENSION_POINT) reloadBadges();
      if (manager && !change.enabled && change.kind !== 'point') removeGuests(manager, change);
    }
    function changed(event: Event): void {
      const change = (event as CustomEvent<IExtensionChange>).detail;
      channel?.postMessage(change);
      refresh(change);
      // A newly enabled slot needs a fresh host-signed closure. Never reload another tab's draft.
      if (change?.enabled && change.kind === 'slot') window.location.reload();
    }
    if (channel) channel.onmessage = (event: MessageEvent<IExtensionChange>) => refresh(event.data);
    window.addEventListener(EXTENSIONS_CHANGED, changed);
    return () => {
      channel?.close();
      window.removeEventListener(EXTENSIONS_CHANGED, changed);
    };
  }, [manager, reloadBadges]);
}
