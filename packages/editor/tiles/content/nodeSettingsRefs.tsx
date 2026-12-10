// Reference pickers rendered in the gutter beside a mounted block form's bindable fields.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import { EditingSession } from '@mosetta/content';
import type { IEditingState } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import { isRefValue, parseRef } from '@mosetta/runtime/client';
import type { IRefTreeNode } from '@mosetta/runtime/client';
import { SettingsTabCatalog } from '../canvas/settingsTabs';
import { ensureRefsEditing } from './refsEditing';
import type { IRefOption } from './refsEditing';
import { SearchField } from './searchField';

interface IFieldBox {
  readonly field: string;
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

/** the picker's greatest height (nodeSettings.css: .settings__picker max-height) plus its shadow */
const PICKER_HEIGHT = 430;

const textOf = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value));

/** where the marked fields of a mounted form sit, relative to `container` — re-measured as the form changes */
function useFieldBoxes(container: RefObject<HTMLElement | null>, fields: readonly string[]): IFieldBox[] {
  const [boxes, setBoxes] = useState<IFieldBox[]>([]);
  const key = fields.join('|');
  useEffect(() => {
    const root = container.current;
    if (!root || !fields.length) {
      setBoxes([]);
      return undefined;
    }
    // the popover's tab shown (settingsTabs.ts): a field on another tab is out of sight, and so is its circle
    const tabbed = root.closest('[data-settings-tab]');
    const measure = (): void => {
      const origin = root.getBoundingClientRect();
      const showing = tabbed?.getAttribute('data-settings-tab') ?? null;
      const next: IFieldBox[] = [];
      for (const field of fields) {
        // a selector would have to quote the field's name; scanning is simpler and cannot misfire
        const element = [...root.querySelectorAll('[data-field]')].find((el) => el.getAttribute('data-field') === field);
        if (!element || (showing && SettingsTabCatalog.tabOf(element) !== showing)) continue;
        const rect = element.getBoundingClientRect();
        next.push({ field, top: rect.top - origin.top, left: rect.left - origin.left, width: rect.width, height: rect.height });
      }
      // the mounted form's own height rides along — a picker taller than the rest of the form reserves room
      const form = root.firstElementChild;
      next.push({ field: '', top: 0, left: 0, width: 0, height: form ? form.getBoundingClientRect().height : 0 });
      setBoxes((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    // the observers of the element's OWN window: a host realm may not expose them as globals
    const view = root.ownerDocument.defaultView;
    const mutations = view?.MutationObserver ? new view.MutationObserver(measure) : null;
    mutations?.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    const resize = view?.ResizeObserver ? new view.ResizeObserver(measure) : null;
    resize?.observe(root);
    const switches = tabbed && view?.MutationObserver ? new view.MutationObserver(measure) : null;
    if (tabbed) switches?.observe(tabbed, { attributes: true, attributeFilter: ['data-settings-tab'] });
    return () => {
      mutations?.disconnect();
      resize?.disconnect();
      switches?.disconnect();
    };
  }, [container, key]);
  return boxes;
}

/** Keeps the `data-mosetta-bound` marker synced on every currently bound `[data-field]` element. */
function useBoundFieldMarkers(container: RefObject<HTMLElement | null>, boundFields: string): void {
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return undefined;
    const bound = new Set(boundFields ? boundFields.split('|') : []);
    const mark = (): void => {
      for (const el of root.querySelectorAll('[data-field]')) {
        const on = bound.has(el.getAttribute('data-field') ?? '');
        if (on !== el.hasAttribute('data-mosetta-bound')) {
          if (on) el.setAttribute('data-mosetta-bound', '');
          else el.removeAttribute('data-mosetta-bound');
        }
      }
    };
    mark();
    const view = root.ownerDocument.defaultView;
    const watch = view?.MutationObserver ? new view.MutationObserver(mark) : null;
    watch?.observe(root, { subtree: true, childList: true });
    return () => {
      watch?.disconnect();
      for (const el of root.querySelectorAll('[data-mosetta-bound]')) el.removeAttribute('data-mosetta-bound');
    };
  }, [container, boundFields]);
}

function RefProviderGroup({ option, current, needle, onPick, onCreate }: {
  option: IRefOption;
  current: { name: string; key: string } | null;
  needle: string;
  onPick(name: string, key: string): void;
  onCreate(name: string): void;
}): ReactElement {
  const matches = (label: string, value: unknown, where: readonly string[]): boolean => !needle
    || [label, textOf(value), ...where].some((part) => part.toLowerCase().includes(needle));
  return (
    <div data-ref-provider={option.name}>
      <div className="settings__picker-group">
        <span>{option.name}</span>
        <span className="settings__picker-where">{option.where}</span>
      </div>
      {option.entries.filter((entry) => matches(entry.label, entry.value, option.usedBy[entry.key] ?? [])).map((entry) => {
        const isCurrent = current?.name === option.name && current.key === entry.key;
        // who reads it, unless the name already says so (a key made after its node)
        const readers = (option.usedBy[entry.key] ?? []).filter((where) => !entry.label.startsWith(where));
        return (
          <button key={entry.key}
                  type="button"
                  className={`settings__picker-row${isCurrent ? ' settings__picker-row--current' : ''}`}
                  data-ref-entry={entry.key}
                  onClick={() => onPick(option.name, entry.key)}>
            <span className="settings__picker-key">
              {entry.label}
              {readers.length ? <span className="settings__picker-where">{`\u00A0· ${readers.join(', ')}`}</span> : null}
            </span>
            <span className="settings__picker-value">{textOf(entry.value)}</span>
          </button>
        );
      })}
      {option.canCreate ? (
        <button type="button"
                className="settings__picker-row"
                data-ref-create={option.name}
                onClick={() => onCreate(option.name)}>
          <span>+ New value in {option.name}</span>
        </button>
      ) : null}
    </div>
  );
}

/** the list a picker circle opens: every reachable provider, what it hands out, and the way back */
function RefPicker({ top, field, current, options, shown, onPick, onCreate, onUnbind, onShow, onClose }: {
  top: number;
  field: string;
  current: { name: string; key: string } | null;
  options: readonly IRefOption[];
  shown: unknown;
  onPick(name: string, key: string): void;
  onCreate(name: string): void;
  onUnbind(): void;
  onShow(): void;
  onClose(): void;
}): ReactElement {
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (event: MouseEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', away, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('mousedown', away, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [onClose]);
  // the value in use is where the list opens — not somewhere the author has to scroll to
  useLayoutEffect(() => {
    const picker = ref.current;
    const row = picker?.querySelector<HTMLElement>('.settings__picker-row--current');
    if (picker && row) picker.scrollTop = Math.max(0, row.offsetTop - (picker.clientHeight - row.offsetHeight) / 2);
  }, []);
  const needle = query.trim().toLowerCase();
  return (
    <div ref={ref}
         className="settings__picker"
         style={{ top }}
         data-test-id="settings-ref-picker"
         data-ref-field={field}>
      <SearchField className="settings__picker-search-field">
        <input className="settings__picker-search"
               autoFocus
               placeholder="Search values"
               value={query}
               onChange={(e) => setQuery(e.target.value)} />
      </SearchField>
      {options.length === 0 ? <div className="settings__picker-empty">No block around hands out values</div> : null}
      {options.map((option) => (
        <RefProviderGroup key={option.name}
                          option={option}
                          current={current}
                          needle={needle}
                          onPick={onPick}
                          onCreate={onCreate} />
      ))}
      {current ? (
        <>
          <button type="button"
                  className="settings__picker-action"
                  data-ref-show
                  onClick={onShow}>
            Show {current.name}
          </button>
          <button type="button"
                  className="settings__picker-action"
                  data-ref-unbind
                  onClick={onUnbind}>
            None&nbsp;· keep “{textOf(shown)}” as text
          </button>
        </>
      ) : null}
    </div>
  );
}

/**
 * The circles beside the form's bindable fields, and the picker one of them opens. Reads and
 * writes through the workbench's reference editor, as one undoable step per choice.
 */
export function FieldRefs({ container, session, state, node }: {
  container: RefObject<HTMLElement | null>;
  session: EditingSession;
  state: IEditingState;
  node: IRefTreeNode;
}): ReactElement | null {
  const di = useDi(DI_CONTAINER_TOKEN);
  const refs = ensureRefsEditing(di);
  const [, setLoads] = useState(0);
  useEffect(() => refs.subscribe(() => setLoads((n) => n + 1)), [refs]);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => setOpen(null), [node.id]);
  const fields = refs.bindable(node.reference);
  const measured = useFieldBoxes(container, fields);
  const formHeight = measured.find((box) => box.field === '')?.height ?? 0;
  const boxes = measured.filter((box) => box.field !== '');
  const opened = boxes.find((box) => box.field === open);
  const reserve = opened ? Math.max(0, opened.top + opened.height + 4 + PICKER_HEIGHT - formHeight) : 0;
  const doc = state.doc as unknown as IRefTreeNode | null;
  const settings = node.settings ?? {};
  useBoundFieldMarkers(container, fields.filter((field) => isRefValue(settings[field])).join('|'));
  if (!doc || !boxes.length) return null;
  const views = state.views;
  const apply = (patches: ReturnType<typeof refs.bindPatches>): void => {
    session.updateNodesSettings(patches);
    setOpen(null);
  };
  return (
    <>
      {reserve ? <div style={{ height: reserve }} /> : null}
      {boxes.map((box) => {
        const value = settings[box.field];
        const bound = isRefValue(value) ? parseRef(value.$ref) : null;
        return (
          <div key={box.field}>
            <button type="button"
                    className={`settings__ref${bound ? ' settings__ref--bound' : ''}`}
                    style={{ top: box.top + box.height / 2, left: box.left + box.width + 6 }}
                    data-tooltip={bound
                      ? `The value comes from ${bound.name}\u00A0· ${bound.key} — click to pick another or unlink it`
                      : 'Take the value from another block — click to pick one'}
                    aria-label={bound ? `${box.field}: from ${bound.name}` : `${box.field}: pick a value`}
                    data-test-id="settings-ref"
                    data-ref-field={box.field}
                    data-ref-bound={bound ? bound.name : undefined}
                    onClick={() => setOpen(open === box.field ? null : box.field)} />
            {open === box.field ? (
              <RefPicker top={box.top + box.height + 4}
                         field={box.field}
                         current={bound}
                         options={refs.options(doc, node.id, views, box.field)}
                         shown={bound ? refs.read(doc, node.id, value as { $ref: string }, {}) : value}
                         onPick={(name, key) => apply(refs.bindPatches(doc, node.id, settings, box.field, name, views, key))}
                         onCreate={(name) => apply(refs.bindPatches(doc, node.id, settings, box.field, name, views))}
                         onUnbind={() => apply(refs.unbindPatches(doc, node.id, settings, box.field))}
                         onShow={() => {
                           const providerId = refs.providerOf(doc, node.id, value);
                           if (!providerId) return;
                           session.hoverNode(providerId);
                           setTimeout(() => session.hoverNode(null), 1500);
                         }}
                         onClose={() => setOpen(null)} />
            ) : null}
          </div>
        );
      })}
    </>
  );
}
