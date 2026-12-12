// "Updates on this page": the blocks of the page that have newer versions, by
// distribution — from which versions to which, what each version on the way says it changed, a
// checkbox for every block of it the page holds. "Update selected" moves them in ONE undoable step
// of the draft; the preview and the publication are the author's check, as for any edit.
// Portalled like the publish dialog, inside the hosting module's scope class.
import { useState } from 'react';
import type { ReactElement, ReactPortal } from 'react';
import { createPortal } from 'react-dom';
import { useComponent } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import type { IUpgradeGroup } from './blockUpgrades';
import './updatesModal.css';

/** a block of a distribution, as the window selects it */
export const upgradeKey = (namespace: string, name: string): string => `${namespace}/${name}`;

function UpdatesGroupSection({ group, selected, busy, onToggle }: {
  group: IUpgradeGroup;
  selected: ReadonlySet<string>;
  busy: boolean;
  onToggle: (key: string) => void;
}): ReactElement {
  return (
    <section className="updates-modal__group"
             data-test-id="updates-group"
             data-namespace={group.namespace}>
      <div className="updates-modal__group-title">
        {`${group.title} ${group.fromVersions.join(', ')}\u00A0→ ${group.toVersion}`}
      </div>
      {group.changes.length ? (
        <details className="updates-modal__changes">
          <summary>What changed</summary>
          {group.changes.map((entry) => (
            <div key={entry.version}
                 className="updates-modal__version">
              <div className="updates-modal__version-name">{entry.version}</div>
              <pre>{entry.changes}</pre>
            </div>
          ))}
        </details>
      ) : null}
      <div className="updates-modal__blocks">
        {group.blocks.map((block) => {
          const key = upgradeKey(group.namespace, block.name);
          return (
            <label key={key}
                   className="updates-modal__block">
              <input type="checkbox"
                     data-test-id="updates-block"
                     data-block={key}
                     checked={selected.has(key)}
                     disabled={busy}
                     onChange={() => onToggle(key)} />
              {block.count > 1 ? `${block.name} ×${block.count}` : block.name}
            </label>
          );
        })}
      </div>
    </section>
  );
}

export function UpdatesModal({ host, groups, busy, onCancel, onConfirm }: {
  /** the document the dialog goes into — the host module's own */
  host: Document;
  groups: readonly IUpgradeGroup[];
  busy: boolean;
  onCancel: () => void;
  /** the blocks to update, by upgradeKey */
  onConfirm: (selected: ReadonlySet<string>) => void;
}): ReactPortal {
  const self = useComponent().reference;
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(groups.flatMap((g) => g.blocks.map((b) => upgradeKey(g.namespace, b.name)))));
  const count = groups.reduce((sum, g) => sum + g.blocks.filter((b) => selected.has(upgradeKey(g.namespace, b.name))).reduce((n, b) => n + b.count, 0), 0);
  const toggle = (key: string): void => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };
  return createPortal(
    <div className={tileScopeClass(self)}
         style={{ display: 'contents' }}>
      <div className="updates-modal__overlay"
           data-test-id="updates-modal"
           onClick={() => {
             if (!busy) onCancel();
           }}
           onKeyDown={(e) => {
             if (e.key === 'Escape' && !busy) onCancel();
           }}>
        <div className="updates-modal"
             role="dialog"
             aria-label="Updates on this page"
             onClick={(e) => e.stopPropagation()}>
          <div className="updates-modal__title">Updates on this page</div>
          <div className="updates-modal__text">
            The page keeps each block at the version it was placed with. Updated here, in the draft —
            the preview shows the result, publishing makes it the page.
          </div>
          {groups.map((group) => (
            <UpdatesGroupSection key={group.namespace}
                                 group={group}
                                 selected={selected}
                                 busy={busy}
                                 onToggle={toggle} />
          ))}
          <div className="updates-modal__actions">
            <button type="button"
                    className="updates-modal__button"
                    disabled={busy}
                    onClick={onCancel}>Cancel</button>
            <button type="button"
                    className="updates-modal__button updates-modal__button--main"
                    data-test-id="updates-confirm"
                    disabled={busy || count === 0}
                    onClick={() => onConfirm(selected)}>
              {busy ? 'Updating…' : `Update selected (${count})`}
            </button>
          </div>
        </div>
      </div>
    </div>,
    host.body,
  );
}
