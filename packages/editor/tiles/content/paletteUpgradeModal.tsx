import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { useComponent } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import { useServerActionCall } from '@mosetta/react/server-action';
import { ConfirmDialog, Modal, Select } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import type { IRollbackPlan, IUpgradeBatch, IUpgradePlan } from '../../src/upgrades/upgrades';
import {
  applyPaletteUpgradeToken,
  listUpgradeBatchesToken,
  planPaletteUpgradeToken,
  rollbackUpgradeBatchToken,
} from './contentCommon';
import { RollbackPreviewList, UpgradeBatchesList, UpgradePlanBody } from './paletteUpgradeSections';
import './paletteUpgrade.css';

export interface IPaletteUpgradeModalProps {
  readonly open: boolean;
  readonly palette: string;
  readonly initialVersion: string;
  readonly versions: readonly string[];
  readonly onClose: () => void;
}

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

function usePaletteUpgradeController(open: boolean, palette: string, initialVersion: string) {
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
    if (!plan || selected.size === 0) return;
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

function UpgradeModalHeaderControls(props: {
  readonly tab: 'plan' | 'history';
  readonly batchCount: number;
  readonly targetVersion: string;
  readonly versionOptions: readonly { readonly value: string; readonly label: string }[];
  readonly onSelectTab: (tab: 'plan' | 'history') => void;
  readonly onChangeVersion: (ver: string) => void;
}): ReactElement {
  return (
    <div className="palette-upgrade__controls">
      <div className="palette-upgrade__tabs">
        <button type="button"
                className={`palette-upgrade__tab${props.tab === 'plan' ? ' palette-upgrade__tab--active' : ''}`}
                data-test-id="palette-upgrade-tab-plan"
                onClick={() => props.onSelectTab('plan')}>Plan</button>
        <button type="button"
                className={`palette-upgrade__tab${props.tab === 'history' ? ' palette-upgrade__tab--active' : ''}`}
                data-test-id="palette-upgrade-tab-history"
                onClick={() => props.onSelectTab('history')}>{`History (${props.batchCount})`}</button>
      </div>
      {props.tab === 'plan' && props.versionOptions.length > 0 ? (
        <Select ariaLabel="Target palette version"
                testId="palette-upgrade-version-select"
                value={props.targetVersion}
                options={props.versionOptions}
                onChange={props.onChangeVersion} />
      ) : null}
    </div>
  );
}

export function PaletteUpgradeModal(props: IPaletteUpgradeModalProps): ReactElement | null {
  const { open, palette, initialVersion, versions, onClose } = props;
  const scopeClass = tileScopeClass(useComponent().reference);
  const [tab, setTab] = useState<'plan' | 'history'>('plan');
  const ctrl = usePaletteUpgradeController(open, palette, initialVersion);
  if (!open) return null;

  const versionOptions = versions.map((v) => ({ value: v, label: `v${v}` }));
  const applyLabel = ctrl.busy ? 'Working…' : ctrl.publish ? `Upgrade & publish (${ctrl.selected.size})` : `Create upgrade drafts (${ctrl.selected.size})`;
  const footer = (
    <div className="palette-upgrade__footer">
      <button type="button"
              className="palette-upgrade__btn"
              onClick={onClose}>Close</button>
      {tab === 'plan' ? (
        <button type="button"
                className="palette-upgrade__btn palette-upgrade__btn--primary"
                data-test-id="palette-upgrade-apply-btn"
                disabled={ctrl.busy || !ctrl.plan || ctrl.selected.size === 0}
                onClick={() => {
                  void ctrl.applySelected();
                }}>{applyLabel}</button>
      ) : null}
    </div>
  );

  return (
    <>
      <Modal open={open}
             title={`Upgrade ${palette} in project`}
             description="Review traffic-light compatibility across pages and prefabs before applying."
             size="md"
             scopeClassName={scopeClass}
             testId="palette-upgrade-modal"
             footer={footer}
             onClose={onClose}>
        <div className="palette-upgrade"
             data-frozen={ctrl.busy ? '1' : undefined}
             aria-busy={ctrl.busy || undefined}>
          <UpgradeModalHeaderControls tab={tab}
                                      batchCount={ctrl.batches.length}
                                      targetVersion={ctrl.targetVersion}
                                      versionOptions={versionOptions}
                                      onSelectTab={setTab}
                                      onChangeVersion={(next) => {
                                        ctrl.setTargetVersion(next);
                                        void ctrl.loadPlan(next);
                                      }} />
          {ctrl.error ? <div className="palette-upgrade__banner palette-upgrade__banner--error">{ctrl.error}</div> : null}
          {ctrl.banner ? <div className="palette-upgrade__banner palette-upgrade__banner--ok">{ctrl.banner}</div> : null}
          {tab === 'plan' ? (
            <UpgradePlanBody plan={ctrl.plan}
                             selected={ctrl.selected}
                             publish={ctrl.publish}
                             busy={ctrl.busy}
                             onToggleEntity={ctrl.toggleEntity}
                             onTogglePublish={ctrl.setPublish} />
          ) : (
            <UpgradeBatchesList batches={ctrl.batches}
                                busy={ctrl.busy}
                                onPreviewRollback={(id) => {
                                  void ctrl.rollback.previewRollback(id);
                                }} />
          )}
        </div>
      </Modal>
      <ConfirmDialog open={ctrl.rollback.preview !== null}
                     title="Confirm batch rollback"
                     description={ctrl.rollback.preview ? `Batch ${ctrl.rollback.preview.batchId} (${ctrl.rollback.preview.palette}@${ctrl.rollback.preview.toVersion})` : undefined}
                     confirmLabel="Run rollback"
                     tone="danger"
                     busy={ctrl.busy}
                     scopeClassName={scopeClass}
                     testId="palette-upgrade-rollback-confirm"
                     onCancel={() => ctrl.rollback.setPreview(null)}
                     onConfirm={() => {
                       void ctrl.rollback.confirmRollback();
                     }}>
        {ctrl.rollback.preview ? (
          <RollbackPreviewList plan={ctrl.rollback.preview}
                               force={ctrl.rollback.force}
                               onToggleForce={ctrl.rollback.setForce} />
        ) : null}
      </ConfirmDialog>
    </>
  );
}

export function PaletteUpgradeTrigger(props: {
  readonly palette: string;
  readonly version: string;
  readonly versions: readonly string[];
}): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button"
              className="distributions__upgrade-btn"
              data-test-id="palette-upgrade-open-btn"
              onClick={() => setOpen(true)}>
        Upgrade in project
      </button>
      <PaletteUpgradeModal open={open}
                           palette={props.palette}
                           initialVersion={props.version}
                           versions={props.versions}
                           onClose={() => setOpen(false)} />
    </>
  );
}
