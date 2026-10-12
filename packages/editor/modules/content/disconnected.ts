// The distributions the project DISCONNECTED (ADR-0059): the editor offers their blocks no more,
// and the blocks a page already holds stay in it — the site leaves them out, the editor marks them
// (the tree, the settings) and its preview shows a placeholder where each stands.
import { useEffect, useState } from 'react';
import { namespaceOfReference } from '@mosetta/content/units';
import { PROJECT_INFO_PATH } from '../workbench/projectInfo';

interface IDisconnection {
  /** the disconnected distributions, by namespace */
  readonly disabled: readonly string[];
  /** where the project's settings are — the platform's own site; null on a dev server */
  readonly platformOrigin: string | null;
  /**
   * Whether a platform describes the project: false on a DEV server (no description there — the
   * person at it writes the distributions), null until known or when the asking failed
   */
  readonly described: boolean | null;
}

const NOTHING_OFF: IDisconnection = { disabled: [], platformOrigin: null, described: null };

/** the project's description, asked once per page — a change in the cabinet shows on reload */
let asked: Promise<IDisconnection> | null = null;

/**
 * What the project disconnected, and where that is changed — and whether a platform describes the
 * project at all. The project's description says (`/__mosetta__/project`); a host without one
 * disconnects nothing.
 */
export function useDisconnection(): IDisconnection {
  const [known, setKnown] = useState<IDisconnection>(NOTHING_OFF);
  useEffect(() => {
    asked ??= fetch(PROJECT_INFO_PATH, { headers: { accept: 'application/json' } })
      .then(async (res) => (res.ok ? (await res.json()) as { disabledDistributions?: unknown; platformOrigin?: unknown } : null))
      .then((body) => ({
        disabled: Array.isArray(body?.disabledDistributions) ? body.disabledDistributions.filter((n): n is string => typeof n === 'string') : [],
        platformOrigin: typeof body?.platformOrigin === 'string' ? body.platformOrigin : null,
        described: body !== null,
      }))
      .catch(() => NOTHING_OFF);
    let alive = true;
    void asked.then((value) => {
      if (alive && value !== NOTHING_OFF) setKnown(value);
    });
    return () => {
      alive = false;
    };
  }, []);
  return known;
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
