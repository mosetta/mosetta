/**
 * @ui-surface workbench.entity-badges — Status badges beside pages, Canvas blocks and palette versions
 * @ui-case workbench.entity-badges.batch — Visible entities share a request, ignore failures and refresh after toggling a provider
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { z } from 'zod';
import { EntityBadgeContext } from './entityBadge';
import { useEntityBadges } from './entityBadges';
import type { IEntityBadgePayload, IEntityBadgeTarget } from './entityBadges';
import { useExtensionChanges } from './extensionChanges';

const badgeSchema = z.object({
  entityId: z.string().min(1),
  label: z.string().trim().min(1).max(256),
  tone: z.enum(['info', 'warn', 'danger', 'ok']).optional(),
  // Links supplied by other palettes must stay on the same origin.
  href: z.string().max(4096).regex(/^\/(?!\/)/).refine((href) => !/[\\\r\n\t]/.test(href)).optional(),
});

function badgeIndex(results: ReturnType<typeof useEntityBadges>['results']): Map<string, IEntityBadgePayload[]> {
  const index = new Map<string, IEntityBadgePayload[]>();
  for (const result of results) {
    if (!result?.ok || !Array.isArray(result.data)) continue;
    for (const item of result.data) {
      const parsed = badgeSchema.safeParse(item);
      if (!parsed.success) continue;
      const badges = index.get(parsed.data.entityId) ?? [];
      badges.push(parsed.data);
      index.set(parsed.data.entityId, badges);
    }
  }
  return index;
}

function useVisibleEntities() {
  const entries = useRef(new Map<string, { target: IEntityBadgeTarget; count: number }>());
  const [revision, setRevision] = useState(0);
  const register = useCallback((target: IEntityBadgeTarget) => {
    const key = JSON.stringify(target);
    const entry = entries.current.get(key) ?? { target, count: 0 };
    entries.current.set(key, entry);
    if (++entry.count === 1) setRevision((value) => value + 1);
    return () => {
      if (--entry.count > 0) return;
      entries.current.delete(key);
      setRevision((value) => value + 1);
    };
  }, []);
  // React batches all registration effects of a render. Duplicate references (tree and canvas)
  // share an entry and selecting an already visible block never starts a second request.
  const entities = useMemo(() => [...entries.current.values()].map(({ target }) => target), [revision]);
  return { entities, register };
}

export function EntityBadgesProvider({ children }: { children?: ReactNode }): ReactElement {
  const { entities, register } = useVisibleEntities();
  const { results, reload, status } = useEntityBadges(entities);
  useExtensionChanges(reload);
  const value = useMemo(() => ({
    register,
    badges: badgeIndex(status === 'success' ? results : []),
  }), [register, status, results]);
  return <EntityBadgeContext.Provide value={value}>{children}</EntityBadgeContext.Provide>;
}
