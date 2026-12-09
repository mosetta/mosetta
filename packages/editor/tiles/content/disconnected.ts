// The distributions the project DISCONNECTED: the editor offers their blocks no more,
// and the blocks a page already holds stay in it — the site leaves them out, the editor marks them
// (the tree, the settings) and its preview shows a placeholder where each stands.
import { useEffect, useState } from 'react';
import { useIsPreviewMode } from '@mosetta/react';
import { namespaceOfReference } from '@mosetta/content/units';
import { ProjectInfoStore } from '../workbench/projectInfo';

interface IDisconnection {
  /** the disconnected distributions, by namespace */
  readonly disabled: readonly string[];
  /** where the project's settings are — the platform's own site; null on a dev server */
  readonly platformOrigin: string | null;
}

const NOTHING_OFF: IDisconnection = { disabled: [], platformOrigin: null };

/**
 * What the project disconnected, and where that is changed. The project's description says
 * (`/__mosetta__/project`); a host without one (or an offline embedded sandbox) disconnects nothing.
 */
export function useDisconnection(): IDisconnection {
  const preview = useIsPreviewMode();
  const [known, setKnown] = useState<IDisconnection>(NOTHING_OFF);
  useEffect(() => {
    if (preview) return undefined;
    let alive = true;
    void ProjectInfoStore.describe().then((info) => {
      if (!alive || !info?.disabledDistributions.length) return;
      setKnown({ disabled: info.disabledDistributions, platformOrigin: info.platformOrigin });
    });
    return () => {
      alive = false;
    };
  }, [preview]);
  return preview ? NOTHING_OFF : known;
}

/** the project's disconnected distributions, by namespace */
export function useDisabledDistributions(): readonly string[] {
  return useDisconnection().disabled;
}


/** the disconnected distribution a block (or prefab) comes from, or null */
export function disconnectedOf(reference: string, disabled: readonly string[]): string | null {
  if (!disabled.length) return null;
  const namespace = namespaceOfReference(reference);
  return namespace !== null && disabled.includes(namespace) ? namespace : null;
}
