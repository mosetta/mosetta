import { useEffect } from 'react';
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { ProvidedContext } from '@mosetta/react/internal';
import type { IEntityBadgePayload, IEntityBadgeTarget } from './entityBadges';
import './entityBadge.css';

interface IEntityBadgeContext {
  readonly register: (target: IEntityBadgeTarget) => () => void;
  readonly badges: ReadonlyMap<string, readonly IEntityBadgePayload[]>;
}

// The shell, tree, canvas and list rows can all come from separate tile bundles.
export const EntityBadgeContext = new ProvidedContext<IEntityBadgeContext>('workbench.entityBadges', { shared: true });

function Badge({ badge, testId }: { badge: IEntityBadgePayload; testId: string }): ReactElement {
  const props = {
    className: 'workbench__entity-badge',
    'data-test-id': testId,
    'data-tone': badge.tone ?? 'info',
    'data-tooltip': badge.label,
  };
  if (!badge.href) return <span {...props}>{badge.label}</span>;
  return (
    <Link {...props}
          href={badge.href}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}>
      {badge.label}
    </Link>
  );
}

export function EntityBadge({ target, testId, passive }: { target: IEntityBadgeTarget; testId: string; passive?: boolean }): ReactElement | null {
  const context = EntityBadgeContext.useOptional();
  const register = context?.register;
  const { kind, id, page, pattern, version } = target;
  useEffect(() => register?.({ kind, id, page, pattern, version }), [register, kind, id, page, pattern, version]);
  const badges = context?.badges.get(id);
  if (!badges) return null;
  return (
    <>
      {badges.map((badge, index) => <Badge key={index}
                                           badge={passive ? { ...badge, href: undefined } : badge}
                                           testId={testId} />)}
    </>
  );
}
