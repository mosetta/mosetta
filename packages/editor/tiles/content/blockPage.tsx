// THE BLOCK'S PAGE — live stage, always-open playground settings form, and variants wall.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { useComponent, useDi } from '@mosetta/react';
import { EDITOR_PROJECT_CONFIG_TOKEN, SETTINGS_DRAFT_TOKEN } from '@mosetta/react/internal';
import './blockPage.css';
import './hostedTile.css';
import { PlaygroundSettings, specimenSpec, useBlockFacets, VariantCard } from './blockPagePanels';
import type { TCopiedKind } from './blockPagePanels';
import { frameOf, latestIn, PlaygroundDraft, specimensOf, variantSource } from './blockVariants';
import type { ISpecimen } from './blockVariants';
import { editorReferenceOf, previewMountFor, previewRootOf } from './componentPreview';
import { serializeBlocks } from './editingClipboard';
import { noticesOf } from './editingNotices';
import { formRootOf } from './formRoot';
import { hostedPage, hostFallbackOf } from './mountedTree';
import type { IMountSpec } from './mountedTree';
import { useFeedProjectConfig } from './projectConfig';
import { useMountedTree } from './useMountedTree';

const COPIED_MS = 1600;

function useBlockPlaygroundState(options: {
  readonly component: ICatalogEntry;
  readonly components: readonly ICatalogEntry[];
  readonly libraryRoot: string | undefined;
}): {
  readonly status: 'looking' | 'failed' | 'ready';
  readonly defaults: Record<string, unknown> | null;
  readonly specimens: readonly ISpecimen[];
  readonly picked: number;
  readonly setPicked: (index: number) => void;
  readonly current: ISpecimen | undefined;
  readonly draft: PlaygroundDraft;
  readonly door: DiContainer;
  readonly settings: Record<string, unknown>;
  readonly stageSpec: IMountSpec | null;
  readonly formSpec: IMountSpec | null;
  readonly variantSpecs: readonly IMountSpec[];
} {
  const { component, components, libraryRoot } = options;
  const self = useComponent().reference;
  const di = useDi(DI_CONTAINER_TOKEN);
  useFeedProjectConfig();
  const latest = useMemo(() => latestIn(components.map((c) => c.id)), [components]);
  const facets = useBlockFacets(component, latest);
  const editor = facets.status === 'ready' ? facets.editor : undefined;
  const defaults = facets.status === 'ready' ? facets.defaults : null;
  const specimens = useMemo(() => (defaults ? specimensOf(component.id, editor, defaults) : []), [component.id, editor, defaults]);
  const [picked, setPicked] = useState(0);
  const current = specimens[picked] as ISpecimen | undefined;
  const [draft] = useState(() => new PlaygroundDraft({}));
  const [door] = useState(() => {
    const own = new DiContainer();
    own.registerValueOfToken(SETTINGS_DRAFT_TOKEN, draft);
    if (di.hasByToken(EDITOR_PROJECT_CONFIG_TOKEN)) own.registerValueOfToken(EDITOR_PROJECT_CONFIG_TOKEN, di.getByToken(EDITOR_PROJECT_CONFIG_TOKEN));
    return own;
  });
  const settings = useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const [primed, setPrimed] = useState(false);
  useLayoutEffect(() => {
    if (!current) return;
    draft.reset(current.settings);
    setPrimed(true);
  }, [current, draft]);

  const fallback = hostFallbackOf(self);
  const declared = typeof editor?.preview === 'object' ? editor.preview.reference : undefined;
  const root = declared ?? libraryRoot ?? previewRootOf(self);
  const preview = useMemo(() => previewMountFor(editor, editor?.previewServices), [editor]);
  const frame = useMemo(() => frameOf(component.id, editor), [component.id, editor]);
  const stageSpec = useMemo(
    () => (primed && current ? specimenSpec({ root, frame, reference: component.id, specimen: { settings, children: current.children }, preview, fallback }) : null),
    [primed, current, root, frame, component.id, settings, preview, fallback],
  );
  const variantSpecs = useMemo(
    () => specimens.map((specimen) => specimenSpec({ root, frame, reference: component.id, specimen, preview, fallback })),
    [specimens, root, frame, component.id, preview, fallback],
  );
  const formRoot = useMemo(() => formRootOf(components, component.id, self), [components, component.id, self]);
  const formSpec = useMemo(() => (primed && component.hasEditor
    ? {
      rootReference: formRoot,
      tree: hostedPage(formRoot, [{ id: 'playground-form', reference: editorReferenceOf(component.id), settings: { placement: 'settings' }, children: [] }], fallback),
    }
    : null), [primed, component.hasEditor, component.id, formRoot, fallback]);

  return { status: facets.status, defaults, specimens, picked, setPicked, current, draft, door, settings, stageSpec, formSpec, variantSpecs };
}

function BlockVariantsSection({ specimens, variantSpecs, picked, onPick }: {
  readonly specimens: readonly ISpecimen[];
  readonly variantSpecs: readonly IMountSpec[];
  readonly picked: number;
  readonly onPick: (index: number, specimen: ISpecimen) => void;
}): ReactElement | null {
  if (!specimens.length) return null;
  return (
    <section className="block-page__variants-frame">
      <h2 className="block-page__variants-title">
        Variants
        <span className="block-page__variants-count">{specimens.length}</span>
      </h2>
      {specimens.length === 1 ? (
        <p className="block-page__variants-hint">
          The block declares no variants of its own. Its editor side can list them — see “Copy as JSON”.
        </p>
      ) : null}
      <div className="block-page__variants">
        {specimens.map((specimen, index) => (
          <VariantCard key={specimen.name}
                       specimen={specimen}
                       spec={variantSpecs[index]}
                       picked={index === picked}
                       onPick={() => onPick(index, specimen)} />
        ))}
      </div>
    </section>
  );
}

function BlockPageHeader({ component, distribution, onBack }: {
  readonly component: ICatalogEntry;
  readonly distribution: IDistributionEntry;
  readonly onBack: () => void;
}): ReactElement {
  return (
    <div className="block-page__header">
      <button type="button"
              className="block-page__back"
              data-test-id="block-page-back"
              onClick={onBack}>← {distribution.title}</button>
      <div className="block-page__title-row">
        {component.iconUrl ? (
          <img className="block-page__icon"
               src={component.iconUrl}
               alt=""
               draggable={false} />
        ) : null}
        <h1 className="block-page__title">{component.reference.name}</h1>
        <span className="block-page__meta">{`${component.reference.namespace}@${component.reference.version}`}</span>
      </div>
    </div>
  );
}

export function BlockPage({ component, distribution, components, libraryRoot, onBack }: {
  component: ICatalogEntry;
  distribution: IDistributionEntry;
  components: readonly ICatalogEntry[];
  libraryRoot: string | undefined;
  onBack: () => void;
}): ReactElement {
  const di = useDi(DI_CONTAINER_TOKEN);
  const pg = useBlockPlaygroundState({ component, components, libraryRoot });
  const { ref: stage, failed: stageFailed } = useMountedTree(pg.stageSpec);
  const { ref: form, failed: formFailed } = useMountedTree(pg.formSpec, pg.door);
  const stageFrame = useRef<HTMLElement>(null);
  const changed = pg.current !== undefined && JSON.stringify(pg.settings) !== JSON.stringify(pg.current.settings);
  const [copied, setCopied] = useState<TCopiedKind>(null);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const notices = noticesOf(di);
  const refused = (): void => notices?.show('refuse', 'The browser did not let the page write the clipboard');
  const copyBlock = (): void => {
    if (!pg.current) return;
    const block = { id: 'copied-block', reference: component.id, settings: pg.settings, children: [...pg.current.children] };
    void navigator.clipboard?.writeText(serializeBlocks([block])).then(() => {
      setCopied('block');
      notices?.show('copy', 'Copied the block — paste it on a page');
    }, refused);
  };
  const copyVariant = (): void => {
    if (!pg.defaults || !pg.current) return;
    const text = variantSource(changed || pg.picked === 0 ? 'New variant' : pg.current.name, pg.settings, pg.defaults);
    void navigator.clipboard?.writeText(text).then(() => setCopied('variant'), refused);
  };

  return (
    <div className="block-page"
         data-test-id="block-page"
         data-component={component.id}
         data-block-page={pg.status}>
      <BlockPageHeader component={component}
                       distribution={distribution}
                       onBack={onBack} />
      {pg.status === 'failed' ? <div className="block-page__note">Could not load the block</div> : null}
      <div className="block-page__main">
        <section ref={stageFrame}
                 className="block-page__stage-frame">
          <div className="block-page__stage-head">
            <span className="block-page__stage-name"
                  data-test-id="block-stage-variant">{pg.current?.name ?? '…'}</span>
            {changed ? <span className="block-page__changed"
                             data-test-id="block-changed">changed</span> : null}
            {pg.current?.description ? <span className="block-page__stage-description">{pg.current.description}</span> : null}
          </div>
          <div className="block-page__stage-view">
            {stageFailed ? <div className="block-page__note">Could not render the block</div> : null}
            <div ref={stage}
                 className="block-page__stage"
                 data-test-id="block-stage" />
          </div>
        </section>
        <PlaygroundSettings name={component.reference.name}
                            form={form}
                            hasEditor={component.hasEditor}
                            failed={formFailed}
                            changed={changed}
                            onReset={() => pg.current && pg.draft.reset(pg.current.settings)}
                            onCopyBlock={copyBlock}
                            onCopyVariant={copyVariant}
                            copied={copied} />
        <BlockVariantsSection specimens={pg.specimens}
                              variantSpecs={pg.variantSpecs}
                              picked={pg.picked}
                              onPick={(index, specimen) => {
                                if (index === pg.picked) pg.draft.reset(specimen.settings);
                                pg.setPicked(index);
                                stageFrame.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
                              }} />
      </div>
    </div>
  );
}
