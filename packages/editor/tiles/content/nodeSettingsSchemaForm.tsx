// Fallback settings form generated from a block's JSON Schema when the block ships no editor facet.
import type { ReactElement } from 'react';
import { EditingSession } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import { COLOR_SWATCHES, SchemaFieldsModel } from './nodeSettingsSchemaModel';
import type { ISchemaField } from './nodeSettingsSchemaModel';

interface IFieldEditorProps {
  readonly field: ISchemaField;
  readonly raw: unknown;
  readonly readOnly: boolean;
  readonly onChange: (value: unknown) => void;
}

function EnumSchemaField({ field, raw, readOnly, onChange }: IFieldEditorProps): ReactElement {
  const opts = field.options ?? [];
  const val = typeof raw === 'string' ? raw : (opts[0] ?? '');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ed-muted, #3f3f46)' }}>
      <span style={{ fontWeight: 600 }}>{field.label}</span>
      {opts.length <= 4 ? (
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${opts.length}, minmax(0, 1fr))`, gap: '4px' }}
             data-test-id={`settings-field-${field.key}`}>
          {opts.map((opt) => {
            const active = opt === val;
            return (
              <button key={opt}
                      type="button"
                      disabled={readOnly}
                      data-test-id={`settings-opt-${field.key}-${opt}`}
                      onClick={() => onChange(opt)}
                      style={{
                        padding: '6px 6px',
                        border: `1px solid ${active ? 'var(--ed-active-bg, #18181b)' : 'var(--ed-border, #d4d4d8)'}`,
                        borderRadius: '3px',
                        background: active ? 'var(--ed-active-bg, #18181b)' : 'var(--ed-surface, #ffffff)',
                        color: active ? 'var(--ed-active-ink, #ffffff)' : 'var(--ed-muted, #3f3f46)',
                        font: '500 11px/1.1 inherit',
                        cursor: readOnly ? 'default' : 'pointer',
                        textTransform: 'capitalize',
                      }}>
                {opt.replace(/-/g, ' ')}
              </button>
            );
          })}
        </div>
      ) : (
        <select name={field.key}
                data-test-id={`settings-field-${field.key}`}
                disabled={readOnly}
                value={val}
                style={{ padding: '6px 8px', border: '1px solid var(--ed-border, #d4d4d8)', borderRadius: '4px', font: 'inherit', color: 'var(--ed-ink, #18181b)', background: 'var(--ed-surface, #ffffff)' }}
                onChange={(e) => onChange(e.target.value)}>
          {opts.map((opt) => (
            <option key={opt}
                    value={opt}>{opt}</option>
          ))}
        </select>
      )}
    </div>
  );
}

function ColorSchemaField({ field, raw, readOnly, onChange }: IFieldEditorProps): ReactElement {
  const val = SchemaFieldsModel.isHexColor(raw) ? raw : '#d8b47c';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', color: 'var(--ed-muted, #3f3f46)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <span style={{ fontWeight: 600 }}>{field.label}</span>
        <span style={{ fontFamily: 'monospace', fontSize: '11px', color: 'var(--ed-subtle, #71717a)' }}>{val}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        <input type="color"
               name={field.key}
               data-test-id={`settings-field-${field.key}`}
               disabled={readOnly}
               value={val}
               style={{ width: '30px', height: '26px', padding: '1px', border: '1px solid var(--ed-border, #d4d4d8)', borderRadius: '3px', background: 'var(--ed-surface, #ffffff)', cursor: 'pointer' }}
               onChange={(e) => onChange(e.target.value)} />
        <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
          {COLOR_SWATCHES.map((hex) => (
            <button key={hex}
                    type="button"
                    disabled={readOnly}
                    title={hex}
                    data-test-id={`settings-swatch-${field.key}-${hex.slice(1)}`}
                    onClick={() => onChange(hex)}
                    style={{
                      width: '20px',
                      height: '20px',
                      borderRadius: '2px',
                      border: val.toLowerCase() === hex ? '2px solid var(--ed-ink, #18181b)' : '1px solid var(--ed-border, rgba(0,0,0,0.18))',
                      background: hex,
                      cursor: readOnly ? 'default' : 'pointer',
                      padding: 0,
                    }} />
          ))}
        </div>
      </div>
    </div>
  );
}

function NumberSchemaField({ field, raw, readOnly, onChange }: IFieldEditorProps): ReactElement {
  const min = field.min ?? 0;
  const max = field.max ?? 100;
  const step = field.step ?? 1;
  const val = typeof raw === 'number' ? raw : min;
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', color: 'var(--ed-muted, #3f3f46)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <span style={{ fontWeight: 600 }}>{field.label}</span>
        <span style={{ fontFamily: 'monospace', fontSize: '11px', padding: '1px 6px', borderRadius: '3px', background: 'var(--ed-surface-alt, #f4f4f5)', color: 'var(--ed-ink, #18181b)' }}>
          {Number.isInteger(step) ? Math.round(val) : val.toFixed(1)}
        </span>
      </div>
      <input type="range"
             name={field.key}
             data-test-id={`settings-field-${field.key}`}
             disabled={readOnly}
             min={min}
             max={max}
             step={step}
             value={val}
             style={{ width: '100%', accentColor: 'var(--ed-active-bg, #18181b)', cursor: readOnly ? 'default' : 'pointer' }}
             onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function BooleanSchemaField({ field, raw, readOnly, onChange }: IFieldEditorProps): ReactElement {
  const checked = typeof raw === 'boolean' ? raw : Boolean(field.fallback);
  return (
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', fontSize: '12px', color: 'var(--ed-muted, #3f3f46)', padding: '4px 0', cursor: readOnly ? 'default' : 'pointer' }}>
      <span style={{ fontWeight: 500 }}>{field.label}</span>
      <input type="checkbox"
             name={field.key}
             data-test-id={`settings-field-${field.key}`}
             disabled={readOnly}
             checked={checked}
             style={{ width: '15px', height: '15px', accentColor: 'var(--ed-active-bg, #18181b)', cursor: readOnly ? 'default' : 'pointer' }}
             onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function StringSchemaField({ field, raw, readOnly, onChange }: IFieldEditorProps): ReactElement {
  const value = typeof raw === 'string' ? raw : '';
  const multiline = value.length > 64 || field.key.endsWith('Lead') || field.key === 'lead' || field.key === 'body' || field.key === 'text';
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: 'var(--ed-muted, #3f3f46)' }}>
      <span style={{ fontWeight: 600 }}>{field.label}</span>
      {multiline ? (
        <textarea rows={3}
                  name={field.key}
                  data-test-id={`settings-field-${field.key}`}
                  disabled={readOnly}
                  value={value}
                  style={{ padding: '7px 9px', border: '1px solid var(--ed-border, #d4d4d8)', borderRadius: '4px', font: 'inherit', color: 'var(--ed-ink, #18181b)', background: 'var(--ed-surface, #ffffff)', resize: 'vertical' }}
                  onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input type="text"
               name={field.key}
               data-test-id={`settings-field-${field.key}`}
               disabled={readOnly}
               value={value}
               style={{ padding: '7px 9px', border: '1px solid var(--ed-border, #d4d4d8)', borderRadius: '4px', font: 'inherit', color: 'var(--ed-ink, #18181b)', background: 'var(--ed-surface, #ffffff)' }}
               onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  );
}

function SchemaFieldControl(props: IFieldEditorProps): ReactElement {
  switch (props.field.kind) {
    case 'enum': return <EnumSchemaField {...props} />;
    case 'color': return <ColorSchemaField {...props} />;
    case 'number': return <NumberSchemaField {...props} />;
    case 'boolean': return <BooleanSchemaField {...props} />;
    case 'string': return <StringSchemaField {...props} />;
    default: return Errors.assertNever(props.field.kind);
  }
}

/** Auto-generated settings form for blocks that declare a JSON Schema without a custom editor facet. */
export function SchemaSettingsForm({ session, node, schema, readOnly }: {
  readonly session: EditingSession;
  readonly node: { readonly id: string; readonly settings?: Record<string, unknown> };
  readonly schema: unknown;
  readonly readOnly: boolean;
}): ReactElement {
  const fields = SchemaFieldsModel.fieldsOf(schema);
  if (!fields.length) return <div className="settings__hint">The block has no settings form</div>;
  const current = node.settings ?? {};
  const patch = (key: string, value: unknown): void => session.updateNodesSettings([{ nodeId: node.id, patch: { [key]: value } }]);
  const styleFields = fields.filter((f) => f.kind !== 'string');
  const textFields = fields.filter((f) => f.kind === 'string');
  const renderControl = (field: ISchemaField): ReactElement => (
    <SchemaFieldControl key={field.key}
                        field={field}
                        raw={current[field.key] ?? field.fallback}
                        readOnly={readOnly}
                        onChange={(value) => patch(field.key, value)} />
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0' }}
         data-test-id="schema-settings-form">
      {styleFields.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingBottom: textFields.length ? '12px' : 0, borderBottom: textFields.length ? '1px solid var(--ed-border, #e4e4e7)' : 'none' }}>
          <span style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--ed-subtle, #71717a)' }}>
            Appearance &amp; Controls
          </span>
          {styleFields.map(renderControl)}
        </div>
      ) : null}
      {textFields.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {styleFields.length > 0 ? (
            <span style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--ed-subtle, #71717a)' }}>
              Copy &amp; Content
            </span>
          ) : null}
          {textFields.map(renderControl)}
        </div>
      ) : null}
    </div>
  );
}
