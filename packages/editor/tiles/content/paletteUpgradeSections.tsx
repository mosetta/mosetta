import type { ReactElement } from 'react';
import type {
  IRollbackPlan,
  IUpgradeBatch,
  IUpgradeEntityPlan,
  IUpgradePlan,
  TUpgradeTrafficLight,
} from '../../src/upgrades/upgrades';

const LIGHT_LABELS: Record<TUpgradeTrafficLight, string> = {
  green: '🟢 Compatible',
  yellow: '🟡 Migrated / review',
  red: '🔴 Blocked',
};

export function UpgradeEntityRow(props: {
  readonly entity: IUpgradeEntityPlan;
  readonly checked: boolean;
  readonly busy: boolean;
  readonly onToggle: (key: string) => void;
}): ReactElement {
  const { entity, checked, busy, onToggle } = props;
  const key = `${entity.kind}/${entity.name}`;
  const isRed = entity.light === 'red';
  const editorHref = `/workbench/${entity.kind}/${encodeURIComponent(entity.name)}`;

  return (
    <div className="palette-upgrade__row"
         data-test-id="palette-upgrade-entity"
         data-entity={key}
         data-light={entity.light}>
      <div className="palette-upgrade__row-head">
        <label className="palette-upgrade__row-label">
          <input type="checkbox"
                 data-test-id="palette-upgrade-entity-checkbox"
                 checked={checked}
                 disabled={busy || isRed}
                 onChange={() => onToggle(key)} />
          <strong>{entity.title}</strong>
          <span className="palette-upgrade__row-meta">
            {`${entity.kind}/${entity.name}\u00A0· ${entity.nodes.length}\u00A0${entity.nodes.length === 1 ? 'block' : 'blocks'}`}
          </span>
        </label>
        <span className={`palette-upgrade__pill palette-upgrade__pill--${entity.light}`}>
          {LIGHT_LABELS[entity.light]}
        </span>
      </div>
      {entity.reason ? (
        <p className={`palette-upgrade__row-reason${isRed ? ' palette-upgrade__row-reason--error' : ''}`}>
          {entity.reason}
        </p>
      ) : null}
      {isRed ? (
        <div>
          <a className="palette-upgrade__link"
             data-test-id="palette-upgrade-open-editor"
             href={editorHref}>
            {'Open in editor\u00A0↗'}
          </a>
        </div>
      ) : null}
    </div>
  );
}

export function UpgradePlanBody(props: {
  readonly plan: IUpgradePlan | null;
  readonly selected: ReadonlySet<string>;
  readonly publish: boolean;
  readonly busy: boolean;
  readonly onToggleEntity: (key: string) => void;
  readonly onTogglePublish: (next: boolean) => void;
}): ReactElement {
  const { plan, selected, publish, busy, onToggleEntity, onTogglePublish } = props;
  if (!plan) return <p className="palette-upgrade__note">Loading upgrade plan…</p>;
  return (
    <>
      <div className="palette-upgrade__summary"
           data-test-id="palette-upgrade-summary">
        <span className="palette-upgrade__pill palette-upgrade__pill--green">{`🟢 ${plan.summary.green}\u00A0compatible`}</span>
        <span className="palette-upgrade__pill palette-upgrade__pill--yellow">{`🟡 ${plan.summary.yellow}\u00A0migrated`}</span>
        <span className="palette-upgrade__pill palette-upgrade__pill--red">{`🔴 ${plan.summary.red}\u00A0blocked`}</span>
      </div>
      {plan.managed ? (
        <p className="palette-upgrade__note"
           data-test-id="palette-upgrade-managed-summary">
          {`${plan.managed}\u00a0managed ${plan.managed === 1 ? 'item receives' : 'items receive'} this release when you publish the upgrade.`}
        </p>
      ) : null}
      {plan.entities.length === 0 ? (
        <p className="palette-upgrade__note">{plan.managed ? 'No other pages or prefabs need an upgrade.' : 'All readable pages and prefabs are already up to date for this version.'}</p>
      ) : (
        <div className="palette-upgrade__list">
          {plan.entities.map((entity) => {
            const key = `${entity.kind}/${entity.name}`;
            return (
              <UpgradeEntityRow key={key}
                                entity={entity}
                                checked={selected.has(key)}
                                busy={busy}
                                onToggle={onToggleEntity} />
            );
          })}
        </div>
      )}
      <label className="palette-upgrade__option">
        <input type="checkbox"
               data-test-id="palette-upgrade-publish-toggle"
               checked={publish}
               disabled={busy}
               onChange={(e) => onTogglePublish(e.target.checked)} />
        <span>Publish updated pages immediately (unchecked creates safe drafts)</span>
      </label>
    </>
  );
}

export function UpgradeBatchesList(props: {
  readonly batches: readonly IUpgradeBatch[];
  readonly busy: boolean;
  readonly onPreviewRollback: (batchId: string) => void;
}): ReactElement {
  if (!props.batches.length) {
    return <p className="palette-upgrade__note">No upgrade batches recorded for this palette yet.</p>;
  }
  return (
    <div className="palette-upgrade__list"
         data-test-id="palette-upgrade-batches">
      {props.batches.map((batch) => (
        <div key={batch.batchId}
             className="palette-upgrade__row"
             data-test-id="palette-upgrade-batch-row"
             data-batch-id={batch.batchId}>
          <div className="palette-upgrade__row-head">
            <div>
              <strong>{`${batch.palette}@${batch.toVersion}`}</strong>
              <span className="palette-upgrade__row-meta">
                {`\u00A0· ${batch.mode}\u00A0· ${batch.summary.applied}\u00A0applied`}
              </span>
            </div>
            {batch.rolledBackAtMs ? (
              <span className="palette-upgrade__pill palette-upgrade__pill--yellow">Rolled back</span>
            ) : (
              <button type="button"
                      className="palette-upgrade__btn palette-upgrade__btn--danger"
                      data-test-id="palette-upgrade-rollback-btn"
                      disabled={props.busy}
                      onClick={() => props.onPreviewRollback(batch.batchId)}>
                Rollback
              </button>
            )}
          </div>
          <p className="palette-upgrade__row-meta">
            {`${batch.batchId}\u00A0· ${new Date(batch.createdAtMs).toLocaleString()}`}
          </p>
        </div>
      ))}
    </div>
  );
}

export function RollbackPreviewList(props: {
  readonly plan: IRollbackPlan;
  readonly force: boolean;
  readonly onToggleForce: (next: boolean) => void;
}): ReactElement {
  return (
    <div className="palette-upgrade"
         data-test-id="palette-upgrade-rollback-preview">
      <div className="palette-upgrade__list">
        {props.plan.entities.map((entity) => (
          <div key={`${entity.kind}/${entity.name}`}
               className="palette-upgrade__row">
            <div className="palette-upgrade__row-head">
              <strong>{`${entity.kind}/${entity.name}`}</strong>
              <span className="palette-upgrade__row-meta">{entity.status}</span>
            </div>
            <p className="palette-upgrade__row-reason">{entity.reason}</p>
          </div>
        ))}
      </div>
      {props.plan.modifiedCount > 0 ? (
        <label className="palette-upgrade__option">
          <input type="checkbox"
                 data-test-id="palette-upgrade-rollback-force"
                 checked={props.force}
                 onChange={(e) => props.onToggleForce(e.target.checked)} />
          <span>{`Force rollback of ${props.plan.modifiedCount}\u00A0entity(ies) modified since upgrade`}</span>
        </label>
      ) : null}
      {props.plan.notes.map((note) => (
        <p key={note}
           className="palette-upgrade__note">
          {note}
        </p>
      ))}
    </div>
  );
}
