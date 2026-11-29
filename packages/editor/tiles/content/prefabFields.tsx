// A PREFAB's OPEN FIELDS, from both sides.
//
// On a page, a prefab node is an INSTANCE: its blocks are the prefab's and not changed here, but
// the settings the prefab opens — a button's text, its address — each page sets for itself. The
// form lists them with the prefab's own value as the hint; an emptied field falls back to it.
//
// In the prefab, a block's settings can be OPENED: "each page sets this". The prefab's document
// keeps the list (node, setting, label) — one undoable step per change, like any other edit.
import type { ReactElement } from 'react';
import { EditingSession, FIELDS_SETTING, PageTreeOps } from '@mosetta/content';
import type { IBlueprintNodeDoc, IPrefabField } from '@mosetta/content';
import type { IPrefabTree } from './contentCommon';

type TFieldValues = Record<string, Record<string, unknown>>;

/** settings that are not a block's content: the module versions it was placed with, its styles */
const NOT_OPENABLE = new Set(['versions', 'styles', FIELDS_SETTING]);

/** a scalar setting as an input shows it; anything else shows nothing */
const shown = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

const humanize = (setting: string): string => setting.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

function FieldInput({ value, fallback, onChange, testId }: {
  value: unknown;
  fallback: unknown;
  onChange: (value: unknown) => void;
  testId: string;
}) {
  if (typeof fallback === 'boolean') {
    return (
      <input type="checkbox"
             data-test-id={testId}
             checked={typeof value === 'boolean' ? value : fallback}
             onChange={(e) => onChange(e.target.checked)} />
    );
  }
  return (
    <input className="settings__meta-input"
           data-test-id={testId}
           type={typeof fallback === 'number' ? 'number' : 'text'}
           value={shown(value)}
           placeholder={shown(fallback)}
           onChange={(e) => {
             const raw = e.target.value;
             // emptied: the prefab's own value comes back
             if (raw === '') onChange(undefined);
             else onChange(typeof fallback === 'number' ? Number(raw) : raw);
           }} />
  );
}

/**
 * An instance of a prefab on a page: the fields it opens, and nothing else. With `only` — one of
 * the prefab's blocks, selected on the page to be seen — the fields of that block alone, or nothing.
 */
export function PrefabInstanceForm({ session, node, prefab, only }: {
  session: EditingSession;
  node: IBlueprintNodeDoc;
  prefab: IPrefabTree | null;
  only?: string;
}): ReactElement | null {
  if (!prefab) {
    return (
      <div className="settings__hint"
           data-prefab-unknown>
        A prefab of a library: it is placed as it is, with nothing to set here.
      </div>
    );
  }
  const fields = (prefab.doc.fields ?? []).filter((field) => only === undefined || field.node === only);
  if (!fields.length && only !== undefined) return null;
  if (!fields.length) {
    return (
      <div className="settings__hint"
           data-prefab-closed={prefab.name}>
        The prefab {prefab.name} opens no fields — every page shows it as it is. Open some in the
        prefab itself (the Prefabs panel) to set them page by page.
      </div>
    );
  }
  const values = (node.settings?.[FIELDS_SETTING] ?? {}) as TFieldValues;
  const write = (field: IPrefabField, value: unknown) => {
    const block = { ...values[field.node] };
    if (value === undefined) delete block[field.setting];
    else block[field.setting] = value;
    const next = { ...values, [field.node]: block };
    if (!Object.keys(block).length) delete next[field.node];
    session.updateNodeSettings(node.id, { [FIELDS_SETTING]: next });
  };
  return (
    <div className="settings__meta"
         data-test-id="settings-prefab-fields"
         data-prefab={prefab.name}>
      <div className="settings__target">{only !== undefined ? 'This page sets' : `Prefab ${prefab.name}`}</div>
      {fields.map((field) => {
        const fallback = PageTreeOps.findNode(prefab.doc, field.node)?.settings?.[field.setting];
        return (
          <label key={`${field.node}.${field.setting}`}
                 className="settings__meta-field">
            <span className="settings__meta-label">{field.label}</span>
            <FieldInput value={values[field.node]?.[field.setting]}
                        fallback={fallback}
                        testId={`prefab-field-${field.node}-${field.setting}`}
                        onChange={(value) => write(field, value)} />
          </label>
        );
      })}
    </div>
  );
}

/** in a prefab: which of this block's settings each page sets for itself */
export function OpenFieldsForm({ session, doc, node }: {
  session: EditingSession;
  doc: IBlueprintNodeDoc & { fields?: readonly IPrefabField[] };
  node: IBlueprintNodeDoc;
}): ReactElement | null {
  const settings = Object.entries(node.settings ?? {})
    .filter(([key, value]) => !NOT_OPENABLE.has(key) && (value === null || typeof value !== 'object'));
  if (!settings.length) return null;
  const fields = doc.fields ?? [];
  const openOf = (setting: string) => fields.find((f) => f.node === node.id && f.setting === setting);
  const replace = (setting: string, next: IPrefabField | null) => {
    const others = fields.filter((f) => !(f.node === node.id && f.setting === setting));
    session.setPrefabFields(next ? [...others, next] : others);
  };
  return (
    <div className="settings__meta"
         data-test-id="settings-open-fields">
      <div className="settings__target"
           data-tooltip="An open setting is set by each page that places this prefab; the rest stays the prefab's">
        Each page sets
      </div>
      {settings.map(([setting]) => {
        const open = openOf(setting);
        return (
          <div key={setting}
               className="settings__meta-field">
            <label className="settings__meta-flag">
              <input type="checkbox"
                     data-test-id={`open-field-${setting}`}
                     checked={Boolean(open)}
                     onChange={(e) => replace(setting, e.target.checked ? { node: node.id, setting, label: humanize(setting) } : null)} />
              <span className="settings__meta-label">{humanize(setting)}</span>
            </label>
            {open ? (
              <input className="settings__meta-input"
                     data-test-id={`open-field-label-${setting}`}
                     value={open.label}
                     placeholder="what the page's form calls it"
                     onChange={(e) => replace(setting, { ...open, label: e.target.value || humanize(setting) })} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
