// Playground settings sidebar, variant specimen cards, and facet loading hook for BlockPage.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MutableRefObject, ReactElement } from 'react';
import type { ICatalogEntry } from '@mosetta/content';
import { useDi } from '@mosetta/react';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import type { IMountPreview } from '@mosetta/runtime/client';
import { FORM_HOST_CLASS, SETTINGS_TABS, SettingsTabCatalog } from '../canvas/settingsTabs';
import type { TSettingsTab } from '../canvas/settingsTabs';
import { atOwnVersion, framed } from './blockVariants';
import type { ISpecimen, IVariantFrame, TLatestOf } from './blockVariants';
import { editorReferenceOf } from './componentPreview';
import type { IComponentFacet, IEditorFacet } from './componentPreview';
import { hostedPage, loadModule } from './mountedTree';
import type { IMountSpec } from './mountedTree';
import { useSeen } from './scaledStage';
import { useMountedTree } from './useMountedTree';

export type TCopiedKind = 'block' | 'variant' | null;

export type TBlockFacets
  = | { readonly status: 'looking' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly editor: IEditorFacet | undefined; readonly defaults: Record<string, unknown> };

export interface ISpecimenSpecOptions {
  readonly root: string;
  readonly frame: IVariantFrame | null;
  readonly reference: string;
  readonly specimen: Pick<ISpecimen, 'settings' | 'children'>;
  readonly preview: IMountPreview;
  readonly fallback: string;
}

/** Builds a mount spec for a specimen placed inside its preview frame. */
export function specimenSpec({ root, frame, reference, specimen, preview, fallback }: ISpecimenSpecOptions): IMountSpec {
  return { rootReference: root, tree: hostedPage(root, framed(frame, reference, specimen), fallback), preview };
}

/** Loads a block's component and editor facets along with its default settings. */
export function useBlockFacets(component: ICatalogEntry, latest: TLatestOf): TBlockFacets {
  const holder = useDi(TILES_HOLDER_TOKEN);
  const [facets, setFacets] = useState<TBlockFacets>({ status: 'looking' });
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [editor, block] = await Promise.all([
          component.hasEditor ? loadModule(holder, editorReferenceOf(component.id), component.base) : Promise.resolve(undefined),
          loadModule(holder, component.id, component.base),
        ]);
        const defaults = (block?.module as IComponentFacet | undefined)?.defaultSettings?.() ?? {};
        const facet = editor?.module as IEditorFacet | undefined;
        if (alive) setFacets({ status: 'ready', editor: facet ? atOwnVersion(facet, component.id, latest) : undefined, defaults });
      } catch {
        // fallback: module load failure is represented by the failed facet state
        if (alive) setFacets({ status: 'failed' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [holder, component.id, component.hasEditor, latest]);
  return facets;
}

/** One live variant card in the variants wall — mounted once visible, click sends it to the stage. */
export function VariantCard({ specimen, spec, picked, onPick }: {
  specimen: ISpecimen;
  spec: IMountSpec;
  picked: boolean;
  onPick: () => void;
}): ReactElement {
  const cardRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(cardRef);
  const { ref: stage, failed } = useMountedTree(seen ? spec : null);
  return (
    <div ref={cardRef}
         className={`block-page__variant${picked ? ' block-page__variant--picked' : ''}`}
         role="button"
         tabIndex={0}
         aria-pressed={picked}
         data-test-id="block-variant"
         data-variant={specimen.name}
         data-picked={picked || undefined}
         onClick={onPick}
         onKeyDown={(e) => {
           if (e.key === 'Enter' || e.key === ' ') {
             e.preventDefault();
             onPick();
           }
         }}>
      <div className="block-page__variant-head">
        <span className="block-page__variant-name">{specimen.name}</span>
        {specimen.description ? <span className="block-page__variant-description">{specimen.description}</span> : null}
      </div>
      <div className="block-page__variant-view">
        {failed ? <div className="block-page__note">Could not render this variant</div> : null}
        <div ref={stage}
             className="block-page__variant-stage" />
      </div>
    </div>
  );
}

function usePlaygroundTabs(bodyRef: MutableRefObject<HTMLDivElement | null>): {
  readonly tabs: readonly TSettingsTab[];
  readonly tab: TSettingsTab;
  readonly setWished: (tab: TSettingsTab) => void;
} {
  const [tabs, setTabs] = useState<readonly TSettingsTab[]>([]);
  const [wished, setWished] = useState<TSettingsTab>('main');
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return undefined;
    const look = (): void => {
      const found = SettingsTabCatalog.tabsIn(body);
      setTabs((prev) => (prev.join('|') === found.join('|') ? prev : found));
    };
    look();
    const view = body.ownerDocument.defaultView;
    const watch = view?.MutationObserver ? new view.MutationObserver(look) : null;
    watch?.observe(body, { subtree: true, childList: true });
    return () => watch?.disconnect();
  }, [bodyRef]);
  return { tabs, tab: SettingsTabCatalog.shownTab(tabs, wished), setWished };
}

/** The block's settings form in playground mode with tabs, reset, and clipboard actions. */
export function PlaygroundSettings({ name, form, hasEditor, failed, changed, onReset, onCopyBlock, onCopyVariant, copied }: {
  name: string;
  form: MutableRefObject<HTMLDivElement | null>;
  hasEditor: boolean;
  failed: boolean;
  changed: boolean;
  onReset: () => void;
  onCopyBlock: () => void;
  onCopyVariant: () => void;
  copied: TCopiedKind;
}): ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null);
  const { tabs, tab, setWished } = usePlaygroundTabs(bodyRef);
  return (
    <aside className="block-page__settings"
           data-test-id="block-settings">
      <div className="block-page__settings-head">
        <span className="block-page__settings-name">{name}</span>
        <span className="block-page__settings-note">Playground&nbsp;· nothing is saved</span>
      </div>
      {tabs.length > 1 ? (
        <div className="block-page__tabs"
             role="tablist"
             aria-label="Settings">
          {SETTINGS_TABS.filter((entry) => tabs.includes(entry.id)).map((entry) => (
            <button key={entry.id}
                    type="button"
                    role="tab"
                    className={`block-page__tab${entry.id === tab ? ' block-page__tab--on' : ''}`}
                    data-test-id="block-settings-tab"
                    data-tab={entry.id}
                    aria-selected={entry.id === tab}
                    onClick={() => setWished(entry.id)}>
              {entry.label}
            </button>
          ))}
        </div>
      ) : null}
      <div ref={bodyRef}
           className="block-page__settings-body"
           data-settings-tab={tab}>
        {!hasEditor ? <div className="block-page__note">The block has no settings form</div> : null}
        {failed ? <div className="block-page__note">Could not render the block’s settings</div> : null}
        <div ref={form}
             className={FORM_HOST_CLASS}
             data-test-id="block-settings-form" />
      </div>
      <div className="block-page__settings-foot">
        <div className="block-page__settings-actions">
          <button type="button"
                  className="block-page__action"
                  data-test-id="block-reset"
                  disabled={!changed}
                  onClick={onReset}>
            Reset
          </button>
          <button type="button"
                  className="block-page__action block-page__action--main"
                  data-test-id="block-copy-block"
                  title="Copy the block as it stands here — paste it on a page (Ctrl+V)"
                  onClick={onCopyBlock}>
            {copied === 'block' ? 'Copied' : 'Copy block'}
          </button>
        </div>
        <button type="button"
                className="block-page__json"
                data-test-id="block-copy-variant"
                title="These settings as JSON — an entry of `variants` in the block's .editor.tsx. To paste on a page, use Copy block"
                onClick={onCopyVariant}>
          {copied === 'variant' ? 'Copied' : 'Copy as JSON'}
        </button>
      </div>
    </aside>
  );
}
