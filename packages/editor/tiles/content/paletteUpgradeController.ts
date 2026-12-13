import { useCallback, useEffect, useState } from 'react';
import { useServerActionCall } from '@mosetta/react/server-action';
import type { IRollbackPlan, IUpgradeBatch, IUpgradePlan } from '../../src/upgrades/upgrades';
import {
  applyPaletteUpgradeToken,
  listUpgradeBatchesToken,
  planPaletteUpgradeToken,
  rollbackUpgradeBatchToken,
} from './contentCommon';

function defaultSelectionOf(plan: IUpgradePlan): Set<string> {
  return new Set(
    plan.entities
      .filter((entity) => entity.selectedByDefault && entity.light !== 'red')
      .map((entity) => `${entity.kind}/${entity.name}`),
  );
}

function useRollbackHandlers(
  onRefresh: () => Promise<void>,
  setBusy: (b: boolean) => void,
  setFeedback: (next: { readonly error: string | null; readonly banner?: string | null }) => void,
) {
  const [preview, setPreview] = useState<IRollbackPlan | null>(null);
  const [force, setForce] = useState(false);
  const callRollback = useServerActionCall(rollbackUpgradeBatchToken);

  const previewRollback = async (batchId: string): Promise<void> => {
    setBusy(true);
    setFeedback({ error: null });
    const res = await callRollback({ batchId, dryRun: true });
    setBusy(false);
    if (!res?.ok) {
      setFeedback({ error: res?.message ?? 'Rollback preview failed' });
      return;
    }
    setForce(false);
    setPreview(res.plan);
  };

  const confirmRollback = async (): Promise<void> => {
    if (!preview) return;
    setBusy(true);
    setFeedback({ error: null });
    const res = await callRollback({ batchId: preview.batchId, dryRun: false, force });
    setBusy(false);
    if (!res?.ok) {
      setFeedback({ error: res?.message ?? 'Rollback failed' });
      return;
    }
    setPreview(null);
    setFeedback({ error: null, banner: `Rolled back ${res.restored.length}\u00A0entity(ies); skipped ${res.skipped.length}.` });
    await onRefresh();
  };

  return { preview, setPreview, force, setForce, previewRollback, confirmRollback };
}

export interface IPaletteUpgradeController {
  readonly targetVersion: string;
  readonly plan: IUpgradePlan | null;
  readonly selected: ReadonlySet<string>;
  readonly publish: boolean;
  readonly batches: readonly IUpgradeBatch[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly banner: string | null;
  readonly rollback: ReturnType<typeof useRollbackHandlers>;
  setTargetVersion(version: string): void;
  setPublish(publish: boolean): void;
  loadPlan(version: string): Promise<void>;
  toggleEntity(key: string): void;
  applySelected(): Promise<void>;
}

export function usePaletteUpgradeController(open: boolean, palette: string, initialVersion: string): IPaletteUpgradeController {
  const [targetVersion, setTargetVersion] = useState(initialVersion);
  const [plan, setPlan] = useState<IUpgradePlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [publish, setPublish] = useState(false);
  const [batches, setBatches] = useState<readonly IUpgradeBatch[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const callPlan = useServerActionCall(planPaletteUpgradeToken);
  const callApply = useServerActionCall(applyPaletteUpgradeToken);
  const callBatches = useServerActionCall(listUpgradeBatchesToken);

  const loadPlan = useCallback(async (ver: string) => {
    setBusy(true);
    setError(null);
    const res = await callPlan({ palette, toVersion: ver });
    setBusy(false);
    if (!res?.ok) {
      setError(res?.message ?? 'Failed to compute upgrade plan');
      return;
    }
    setPlan(res.plan);
    setSelected(defaultSelectionOf(res.plan));
  }, [palette, callPlan]);

  const loadBatches = useCallback(async () => {
    const res = await callBatches({ palette, limit: 20 });
    if (res?.ok) setBatches(res.batches);
  }, [palette, callBatches]);

  useEffect(() => {
    if (!open) return;
    setTargetVersion(initialVersion);
    setBanner(null);
    setError(null);
    void loadPlan(initialVersion);
    void loadBatches();
  }, [open, initialVersion, loadPlan, loadBatches]);

  const toggleEntity = (key: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const applySelected = async (): Promise<void> => {
    if (!plan || (selected.size === 0 && !(publish && plan.managed))) return;
    setBusy(true);
    setError(null);
    setBanner(null);
    const entities = plan.entities
      .filter((e) => selected.has(`${e.kind}/${e.name}`) && e.light !== 'red')
      .map((e) => ({ kind: e.kind, name: e.name }));
    const res = await callApply({ palette, toVersion: targetVersion, entities, publish });
    setBusy(false);
    if (!res?.ok) {
      setError(res?.message ?? 'Upgrade failed');
      return;
    }
    const { batch } = res;
    setBanner(`Batch ${batch.batchId}: ${batch.summary.applied}\u00A0applied (${batch.mode}), ${batch.summary.skipped}\u00A0skipped, ${batch.summary.failed}\u00A0failed.`);
    await Promise.all([loadPlan(targetVersion), loadBatches()]);
  };

  const rollback = useRollbackHandlers(
    async () => {
      await Promise.all([loadPlan(targetVersion), loadBatches()]);
    },
    setBusy,
    (next) => {
      setError(next.error);
      if (next.banner !== undefined) setBanner(next.banner);
    },
  );

  return {
    targetVersion, setTargetVersion, plan, selected, publish, setPublish, batches, busy, error, banner,
    loadPlan, toggleEntity, applySelected, rollback,
  };
}
