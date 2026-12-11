import type {
  ICurrentEntityRollbackState,
  IRollbackEntityPlan,
  IRollbackPlan,
  IUpgradeBatch,
  IUpgradeBatchEntry,
  TRollbackEntityStatus,
} from './upgradeTypes';

export const DB_ROLLBACK_NOTE = 'Automatic rollback restores page/prefab revisions or drafts only; tile database schema/data migrations are not rolled back automatically.';

function buildRollbackEntry(
  entry: IUpgradeBatchEntry,
  outcome: { readonly currentLiveRev: number | null; readonly status: TRollbackEntityStatus; readonly reason: string },
): IRollbackEntityPlan {
  return {
    kind: entry.kind,
    name: entry.name,
    prevLiveRev: entry.prevLiveRev,
    currentLiveRev: outcome.currentLiveRev,
    draftId: entry.draftId,
    status: outcome.status,
    reason: outcome.reason,
  };
}

function classifyDraftRollback(entry: IUpgradeBatchEntry, state: ICurrentEntityRollbackState): IRollbackEntityPlan {
  if (state.draftSeq === null) {
    return buildRollbackEntry(entry, { currentLiveRev: state.currentLiveRev, status: 'already_restored', reason: 'Upgrade draft was already discarded or published' });
  }
  if (state.draftSeq > 1) {
    return buildRollbackEntry(entry, { currentLiveRev: state.currentLiveRev, status: 'modified_since_upgrade', reason: `Upgrade draft has newer manual edits (seq ${state.draftSeq})` });
  }
  return buildRollbackEntry(entry, { currentLiveRev: state.currentLiveRev, status: 'ready', reason: 'Unmodified upgrade draft will be discarded' });
}

function classifyPublishRollback(entry: IUpgradeBatchEntry, state: ICurrentEntityRollbackState): IRollbackEntityPlan {
  if (entry.prevLiveRev === null) {
    return buildRollbackEntry(entry, { currentLiveRev: state.currentLiveRev, status: 'missing', reason: 'No previous live revision recorded for rollback' });
  }
  if (state.currentLiveRev === entry.prevLiveRev) {
    return buildRollbackEntry(entry, { currentLiveRev: state.currentLiveRev, status: 'already_restored', reason: `Entity is already at revision r${entry.prevLiveRev}` });
  }
  if (entry.newLiveRev !== null && state.currentLiveRev !== entry.newLiveRev) {
    return buildRollbackEntry(entry, {
      currentLiveRev: state.currentLiveRev,
      status: 'modified_since_upgrade',
      reason: `Newer revision r${String(state.currentLiveRev ?? '?')} was published after upgrade r${entry.newLiveRev}`,
    });
  }
  return buildRollbackEntry(entry, { currentLiveRev: state.currentLiveRev, status: 'ready', reason: `Will restore content of revision r${entry.prevLiveRev}` });
}

/**
 * Computes a dry-run rollback plan for a persisted upgrade batch, protecting entities
 * with newer manual edits (`modified_since_upgrade`) from being overwritten silently.
 */
export function planBatchRollback(
  batch: IUpgradeBatch,
  currentStates: ReadonlyMap<string, ICurrentEntityRollbackState>,
): IRollbackPlan {
  const entities: IRollbackEntityPlan[] = [];
  for (const entry of batch.entries) {
    if (entry.status !== 'applied') continue;
    const state = currentStates.get(`${entry.kind}/${entry.name}`);
    if (!state || !state.exists) {
      entities.push(buildRollbackEntry(entry, { currentLiveRev: null, status: 'missing', reason: 'Entity no longer exists in the project' }));
    } else if (batch.mode === 'draft') {
      entities.push(classifyDraftRollback(entry, state));
    } else {
      entities.push(classifyPublishRollback(entry, state));
    }
  }
  return {
    batchId: batch.batchId,
    palette: batch.palette,
    toVersion: batch.toVersion,
    mode: batch.mode,
    entities,
    readyCount: entities.filter((e) => e.status === 'ready').length,
    modifiedCount: entities.filter((e) => e.status === 'modified_since_upgrade').length,
    notes: [DB_ROLLBACK_NOTE],
  };
}
