// The react ADAPTER over the mounter (treeMounter.ts): the mechanism of keeping one hosted
// application lives in DI, and all this hook adds is react's own bookkeeping — a ref for the
// element, a failed flag, effects for the panel's lifetime. Shared by the two panels that host:
// the palette's preview bubble and the inspector's settings form.
import { useEffect, useRef, useState } from 'react';
import { useDi } from '@distrojs/react/di';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { ensureTreeMounter } from './treeMounter';
import type { IMountSpec } from './mountedTree';

/**
 * Keeps ONE application in the element the returned ref points at. A new tree is handed over
 * (IMountHandle.render); only a different ROOT — a provider on another binding — is worth
 * building a new application for. A null spec leaves the application as it is.
 */
export function useMountedTree(spec: IMountSpec | null): {
  ref: React.MutableRefObject<HTMLDivElement | null>;
  failed: boolean;
} {
  const di = useDi(DI_CONTAINER_TOKEN);
  const [mounted] = useState(() => ensureTreeMounter(di).create());
  const ref = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!spec) return undefined;
    void mounted.show(spec, () => ref.current).then(
      (showing) => {
        if (showing) setFailed(false);
      },
      () => setFailed(true),
    );
    return () => mounted.cancel();
  }, [mounted, spec]);

  useEffect(() => () => mounted.dispose(), [mounted]);

  return { ref, failed };
}
