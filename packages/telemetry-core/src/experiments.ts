import type { IIngestTokenPayload, TTelemetryAttrs } from './types';

/** Attr every event of a visit with experiments carries: the active branches, as JSON `{"<id>":"<branch>"}`. */
export const EXPERIMENTS_ATTR = 'experiments';
/** Attr set to `true` on every event of a QA visit that forces branches with `?__exp=`. */
export const EXPERIMENTS_PREVIEW_ATTR = 'experimentsPreview';

/** The signed experiment claims of a browser token as attrs. */
export function experimentAttrs(claims: Pick<IIngestTokenPayload, 'experiments' | 'experimentsPreview'>): TTelemetryAttrs {
  return {
    ...(typeof claims.experiments === 'string' && claims.experiments ? { [EXPERIMENTS_ATTR]: claims.experiments } : {}),
    ...(claims.experimentsPreview === true ? { [EXPERIMENTS_PREVIEW_ATTR]: true } : {}),
  };
}
