/**
 * @doc Live tile example workbench
 *
 * Embeds any real Mosetta tile directly inside a documentation page using Mosetta's native
 * blueprint renderer. Visitors see the SSR-rendered tile immediately, edit its settings live in
 * the **Live Props** tab without rebuilding, and copy the resulting blueprint JSON or code.
 */

/**
 * @howto Embed a live preview from any `@doc` comment or guide
 *
 * Add a `@preview <pkg>/<tile> { ... }` line or a fenced `preview` block inside any `@doc`
 * comment next to your code. The docs generator wraps the target tile inside `@mosetta/docs/liveExample`
 * and validates the tile address and JSON props during `pnpm run docs:check`.
 *
 * @preview @mosetta/docs/demoCard | Live Tile Preview | {"eyebrow":"LIVE TILE","headline":"Embedded straight from @doc","body":"Click Live Props above to edit this real Mosetta tile in place.","ctaLabel":"Try it","accent":"indigo","badge":"@mosetta/docs/demoCard","compact":false}
 */

import { cloneElement, isValidElement, useMemo, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { IBlueprintNode } from '@mosetta/core';
import { defineComponentSide, useChildren, useNode, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/inline.css';
import './liveExample.styles.css';
import { LIVE_EXAMPLE_DEFAULTS, LiveExamplePropsCodec } from './liveExampleCommon';
import type { ILiveExampleSettings, IPropFieldDescriptor, TExampleTab } from './liveExampleCommon';

interface IFieldControlProps {
  readonly field: IPropFieldDescriptor;
  readonly onChange: (key: string, value: string | number | boolean) => void;
}

function PropFieldControl({ field, onChange }: IFieldControlProps): ReactElement {
  return (
    <label className="docs-live__field">
      <span className="docs-live__field-name">{field.key}</span>
      {field.kind === 'boolean' ? (
        <span className="docs-live__check">
          <input type="checkbox"
                 checked={Boolean(field.value)}
                 onChange={(event) => onChange(field.key, event.target.checked)} />
          <span>{field.value ? 'true' : 'false'}</span>
        </span>
      ) : field.kind === 'number' ? (
        <input type="number"
               className="docs-live__input"
               value={Number(field.value)}
               onChange={(event) => onChange(field.key, Number(event.target.value))} />
      ) : (
        <input type="text"
               className="docs-live__input"
               value={String(field.value)}
               onChange={(event) => onChange(field.key, event.target.value)} />
      )}
    </label>
  );
}

interface IInspectorProps {
  readonly fields: readonly IPropFieldDescriptor[];
  readonly hasTarget: boolean;
  readonly isModified: boolean;
  readonly rawJsonMode: boolean;
  readonly draftJson: string;
  readonly jsonError: string | null;
  readonly onToggleRaw: () => void;
  readonly onReset: () => void;
  readonly onFieldChange: (key: string, value: string | number | boolean) => void;
  readonly onRawChange: (text: string) => void;
}

function LiveExampleInspector(props: IInspectorProps): ReactElement {
  return (
    <div className="docs-live__inspector">
      <div className="docs-live__inspector-bar">
        <span className="docs-live__inspector-label">
          {props.hasTarget ? 'Interactive Tile Settings' : 'Tile Settings (read-only without target reference)'}
        </span>
        <div className="docs-live__actions">
          <button type="button"
                  className="docs-live__btn"
                  onClick={props.onToggleRaw}>
            {props.rawJsonMode ? 'Form' : 'JSON'}
          </button>
          {props.isModified ? (
            <button type="button"
                    className="docs-live__btn"
                    onClick={props.onReset}>
              Reset
            </button>
          ) : null}
        </div>
      </div>

      {props.rawJsonMode || props.fields.length === 0 ? (
        <div>
          <textarea className="docs-live__textarea"
                    value={props.draftJson}
                    aria-label="Tile settings JSON"
                    onChange={(event) => props.onRawChange(event.target.value)} />
          {props.jsonError ? <p className="docs-live__error">{props.jsonError}</p> : null}
        </div>
      ) : (
        <div className="docs-live__fields">
          {props.fields.map((field) => (
            <PropFieldControl key={field.key}
                              field={field}
                              onChange={props.onFieldChange} />
          ))}
        </div>
      )}
    </div>
  );
}

function LiveExampleCode({ label, code }: { readonly label: string; readonly code: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copyCode = (): void => {
    void navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {
        // safe: clipboard write may be unavailable or denied in restricted contexts
      },
    );
  };
  return (
    <div className="docs-live__code-wrap">
      <div className="docs-live__code-bar">
        <span>{label}</span>
        <button type="button"
                className="docs-live__btn"
                onClick={copyCode}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="docs-live__pre"><code>{code}</code></pre>
    </div>
  );
}

const TABS: readonly { readonly id: TExampleTab; readonly label: string }[] = [
  { id: 'preview', label: 'Preview' },
  { id: 'props', label: 'Live Props' },
  { id: 'code', label: 'Code' },
];

interface IHeaderProps {
  readonly title: string;
  readonly tileAddress: string;
  readonly tab: TExampleTab;
  readonly onSelectTab: (tab: TExampleTab) => void;
}

function LiveExampleHeader({ title, tileAddress, tab, onSelectTab }: IHeaderProps): ReactElement {
  return (
    <header className="docs-live__head">
      <div className="docs-live__meta">
        <span className="docs-live__dot"
              aria-hidden="true" />
        <span className="docs-live__title"><Inline text={title} /></span>
        <span className="docs-live__badge">{tileAddress}</span>
      </div>
      <div className="docs-live__tabs"
           role="tablist"
           aria-label="Live example views">
        {TABS.map((item) => (
          <button key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  className="docs-live__tab"
                  onClick={() => onSelectTab(item.id)}>
            {item.label}
          </button>
        ))}
      </div>
    </header>
  );
}

function renderLiveStage(options: {
  readonly initialChildren: readonly ReactNode[];
  readonly active: boolean;
  readonly liveNode: IBlueprintNode;
}): ReactNode {
  if (!options.active) return options.initialChildren;
  const firstChild = options.initialChildren.find(
    (child): child is ReactElement<{ moduleTreeNode?: IBlueprintNode; inheritedSsr?: boolean }> => isValidElement(child),
  );
  return firstChild ? cloneElement(firstChild, { moduleTreeNode: options.liveNode, inheritedSsr: false }) : options.initialChildren;
}

export default defineComponentSide<ILiveExampleSettings>({
  Component() {
    const styler = useStyler();
    const { id: nodeId } = useNode();
    const settings = useSettings<ILiveExampleSettings>();
    const initialChildren = useChildren({ max: 'many' });

    const initialParsed = useMemo(() => LiveExamplePropsCodec.parseProps(settings.initialPropsJson), [settings.initialPropsJson]);
    const [tab, setTab] = useState<TExampleTab>('preview');
    const [rawJsonMode, setRawJsonMode] = useState(false);
    const [editedProps, setEditedProps] = useState<Record<string, unknown> | null>(null);
    const [draftJson, setDraftJson] = useState<string>(settings.initialPropsJson || '{}');
    const [jsonError, setJsonError] = useState<string | null>(null);

    const activeProps = editedProps ?? initialParsed.props;
    const targetRef = (settings.targetReference ?? '').trim();
    const tileAddress = settings.tileAddress || '@mosetta/docs/demoCard';
    const title = settings.title?.trim() || tileAddress;
    const fields = useMemo(() => LiveExamplePropsCodec.describeFields(activeProps), [activeProps]);
    const codeSnippet = useMemo(
      () => LiveExamplePropsCodec.formatCodeSnippet({ tileAddress, targetReference: targetRef, props: activeProps, customCode: settings.code ?? '' }),
      [tileAddress, targetRef, activeProps, settings.code],
    );
    const liveNode = useMemo<IBlueprintNode>(
      () => ({ id: `${nodeId}-live-tile`, reference: targetRef, settings: activeProps, children: [] }),
      [nodeId, targetRef, activeProps],
    );

    const updateField = (key: string, value: string | number | boolean): void => {
      const next = LiveExamplePropsCodec.updateField(activeProps, key, value);
      setEditedProps(next);
      setDraftJson(JSON.stringify(next, null, 2));
      setJsonError(null);
    };

    const handleRawJson = (nextText: string): void => {
      setDraftJson(nextText);
      const parsed = LiveExamplePropsCodec.parseProps(nextText);
      setJsonError(parsed.error);
      if (!parsed.error) setEditedProps(parsed.props);
    };

    const resetProps = (): void => {
      setEditedProps(null);
      setDraftJson(settings.initialPropsJson || '{}');
      setJsonError(null);
    };

    return (
      <section {...styler.part('root')}
               className="dui-root docs-live">
        <LiveExampleHeader title={title}
                           tileAddress={tileAddress}
                           tab={tab}
                           onSelectTab={setTab} />
        {settings.caption ? <p className="docs-live__caption"><Inline text={settings.caption} /></p> : null}
        {tab !== 'code' ? (
          <div className="docs-live__stage">
            {renderLiveStage({ initialChildren, active: editedProps !== null && Boolean(targetRef), liveNode })}
          </div>
        ) : null}
        {tab === 'props' ? (
          <LiveExampleInspector fields={fields}
                                hasTarget={Boolean(targetRef)}
                                isModified={editedProps !== null}
                                rawJsonMode={rawJsonMode}
                                draftJson={draftJson}
                                jsonError={jsonError}
                                onToggleRaw={() => setRawJsonMode((prev) => !prev)}
                                onReset={resetProps}
                                onFieldChange={updateField}
                                onRawChange={handleRawJson} />
        ) : null}
        {tab === 'code' ? (
          <LiveExampleCode label={settings.code?.trim() ? 'example' : 'blueprint.json'}
                           code={codeSnippet} />
        ) : null}
      </section>
    );
  },
  bindable: { title: 'text', caption: 'text' },
  defaultSettings() {
    return LIVE_EXAMPLE_DEFAULTS;
  },
});
