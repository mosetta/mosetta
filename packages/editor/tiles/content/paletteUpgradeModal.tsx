import { useState } from 'react';
import type { ReactElement } from 'react';
import { useComponent } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import { ConfirmDialog, Modal, Select } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import { usePaletteUpgradeController } from './paletteUpgradeController';
import type { IPaletteUpgradeController } from './paletteUpgradeController';
import { RollbackPreviewList, UpgradeBatchesList, UpgradePlanBody } from './paletteUpgradeSections';
import { UpgradeCapabilityReview, useUpgradeCapabilityConsent } from './paletteUpgradeConsent';
import './paletteUpgrade.css';

export interface IPaletteUpgradeModalProps {
  readonly open: boolean;
  readonly palette: string;
  readonly initialVersion: string;
  readonly versions: readonly string[];
  readonly onClose: () => void;
}

function UpgradeModalHeaderControls(props: {
  readonly tab: 'plan' | 'history';
  readonly batchCount: number;
  readonly targetVersion: string;
  readonly versionOptions: readonly { readonly value: string; readonly label: string }[];
  readonly busy: boolean;
  readonly onSelectTab: (tab: 'plan' | 'history') => void;
  readonly onChangeVersion: (ver: string) => void;
}): ReactElement {
  return (
    <div className="palette-upgrade__controls">
      <div className="palette-upgrade__tabs">
        <button type="button"
                className={`palette-upgrade__tab${props.tab === 'plan' ? ' palette-upgrade__tab--active' : ''}`}
                data-test-id="palette-upgrade-tab-plan"
                disabled={props.busy}
                onClick={() => props.onSelectTab('plan')}>Plan</button>
        <button type="button"
                className={`palette-upgrade__tab${props.tab === 'history' ? ' palette-upgrade__tab--active' : ''}`}
                data-test-id="palette-upgrade-tab-history"
                disabled={props.busy}
                onClick={() => props.onSelectTab('history')}>{`History (${props.batchCount})`}</button>
      </div>
      {props.tab === 'plan' && props.versionOptions.length > 0 ? (
        <Select ariaLabel="Target palette version"
                testId="palette-upgrade-version-select"
                disabled={props.busy}
                value={props.targetVersion}
                options={props.versionOptions}
                onChange={props.onChangeVersion} />
      ) : null}
    </div>
  );
}

function UpgradeContent({ ctrl, consent, tab, busy }: {
  readonly ctrl: IPaletteUpgradeController;
  readonly consent: ReturnType<typeof useUpgradeCapabilityConsent>;
  readonly tab: 'plan' | 'history';
  readonly busy: boolean;
}): ReactElement {
  return (
    <>
      {ctrl.error ? <div className="palette-upgrade__banner palette-upgrade__banner--error">{ctrl.error}</div> : null}
      {ctrl.banner ? <div className="palette-upgrade__banner palette-upgrade__banner--ok">{ctrl.banner}</div> : null}
      {tab === 'plan' ? (
        <>
          <UpgradeCapabilityReview consent={consent}
                                   busy={ctrl.busy} />
          <UpgradePlanBody plan={ctrl.plan}
                           selected={ctrl.selected}
                           publish={ctrl.publish}
                           busy={busy}
                           onToggleEntity={ctrl.toggleEntity}
                           onTogglePublish={ctrl.setPublish} />
        </>
      ) : (
        <UpgradeBatchesList batches={ctrl.batches}
                            busy={busy}
                            onPreviewRollback={(id) => void ctrl.rollback.previewRollback(id)} />
      )}
    </>
  );
}

function UpgradeFooter({ tab, busy, onClose, ctrl, consent }: {
  readonly tab: 'plan' | 'history';
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly ctrl: IPaletteUpgradeController;
  readonly consent: ReturnType<typeof useUpgradeCapabilityConsent>;
}): ReactElement {
  const count = ctrl.selected.size + (ctrl.publish ? ctrl.plan?.managed ?? 0 : 0);
  const applyLabel = busy ? 'Working…' : ctrl.publish ? `Upgrade & publish (${count})` : `Create upgrade drafts (${count})`;
  const consentBlocked = consent.waiting || consent.needsConsent || Boolean(consent.readError);
  return (
    <div className="palette-upgrade__footer">
      <button type="button"
              className="palette-upgrade__btn"
              disabled={busy}
              onClick={onClose}>Close</button>
      {tab === 'plan' ? (
        <button type="button"
                className="palette-upgrade__btn palette-upgrade__btn--primary"
                data-test-id="palette-upgrade-apply-btn"
                disabled={busy || !ctrl.plan || count === 0 || consentBlocked}
                onClick={() => void ctrl.applySelected()}>{applyLabel}</button>
      ) : null}
    </div>
  );
}

export function PaletteUpgradeModal(props: IPaletteUpgradeModalProps): ReactElement | null {
  const { open, palette, initialVersion, versions, onClose } = props;
  const scopeClass = tileScopeClass(useComponent().reference);
  const [tab, setTab] = useState<'plan' | 'history'>('plan');
  const ctrl = usePaletteUpgradeController(open, palette, initialVersion);
  const consent = useUpgradeCapabilityConsent(open, palette, ctrl.targetVersion);
  if (!open) return null;

  const busy = ctrl.busy || consent.saving;
  const versionOptions = versions.map((v) => ({ value: v, label: `v${v}` }));
  return (
    <>
      <Modal open={open}
             title={`Upgrade ${palette} in project`}
             description="Review traffic-light compatibility across pages and prefabs before applying."
             size="md"
             scopeClassName={scopeClass}
             testId="palette-upgrade-modal"
             closeDisabled={busy}
             footer={<UpgradeFooter tab={tab}
                                    busy={busy}
                                    onClose={onClose}
                                    ctrl={ctrl}
                                    consent={consent} />}
             onClose={onClose}>
        <div className="palette-upgrade"
             data-frozen={busy ? '1' : undefined}
             aria-busy={busy || undefined}>
          <UpgradeModalHeaderControls tab={tab}
                                      batchCount={ctrl.batches.length}
                                      targetVersion={ctrl.targetVersion}
                                      versionOptions={versionOptions}
                                      busy={busy}
                                      onSelectTab={setTab}
                                      onChangeVersion={(next) => {
                                        ctrl.setTargetVersion(next);
                                        void ctrl.loadPlan(next);
                                      }} />
          <UpgradeContent ctrl={ctrl}
                          consent={consent}
                          tab={tab}
                          busy={busy} />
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
