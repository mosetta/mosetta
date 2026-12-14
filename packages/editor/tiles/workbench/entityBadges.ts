import { useExtensionPoint } from '@mosetta/react/server-action';
import type { IExtensionPointState } from '@mosetta/react/server-action';

/** Standard Workbench UI extension slot for banners above the Home dashboard. */
export const WORKBENCH_HOME_BANNERS_SLOT = 'workbench.home.banners';

/** Standard Workbench data extension point for entity status badges (pages, blocks, palettes). */
export const ENTITY_BADGES_EXTENSION_POINT = 'mosetta.entity-badges';

export interface IEntityBadgeTarget {
  readonly kind: 'page' | 'block' | 'palette';
  readonly id: string;
}

export interface IEntityBadgePayload {
  readonly entityId: string;
  readonly label: string;
  readonly tone?: 'info' | 'warn' | 'danger' | 'ok';
  readonly href?: string;
}

/** Batch-queries `mosetta.entity-badges` providers for a list of Workbench entities in one HTTP call. */
export function useEntityBadges(
  entities: readonly IEntityBadgeTarget[],
  options: { readonly enabled?: boolean } = {},
): IExtensionPointState<readonly IEntityBadgePayload[]> {
  return useExtensionPoint<{ readonly entities: readonly IEntityBadgeTarget[] }, readonly IEntityBadgePayload[]>({
    point: ENTITY_BADGES_EXTENSION_POINT,
    input: { entities },
    enabled: (options.enabled ?? true) && entities.length > 0,
  });
}
