import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { defineComponentModule, moduleScopeClass, useComponent } from '@distrojs/react';
import { useDi } from '@distrojs/react';
import { useIsPreviewMode, useLocalStorageKey } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import { EServerActionStart } from '@distrojs/server-action/client';
import '../content/workbenchScale.css';
import './palette.css';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ICatalogEntry } from '@distrojs/content';
import { listComponentsToken, listPagesToken } from '../content/contentCommon';
import { unitReference } from '@distrojs/content';
import { publishVocabulary } from '../content/blockVocabulary';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { useSelectionEditingSession } from '../content/useEditingSession';
import { ComponentPreview, IPreviewTarget } from './componentPreview';

// The component palette: the REAL provider catalog (public/modules.json via the `content` server
// module). Stage 5: clicking an item INSERTS a node into the edited draft — the
// component module is loaded through the holder to SEED settings from its defaultSettings()
// (copy-on-insert: the runtime never merges settings).
interface IComponentModuleShape {
  defaultSettings?: () => Record<string, unknown>;
}

/** which branches the user folded away — an arrangement, like the dock's; never content */
const COLLAPSED_KEY = 'distrojs-editor:palette-collapsed';

/**
 * How long a row must be held before its preview appears. Sweeping the list would otherwise mount
 * a module tree per row it passed under — and fire whatever those modules ask their server for.
 */
/** pages living here are LAYOUTS — frames other pages embed live */
const LAYOUTS_PREFIX = '/_layouts/';
const PREVIEW_DELAY_MS = 200;

/**
 * The SPECIMEN catalog — a substitution of DATA, from necessity (code-conventions §7a): the
 * catalog is a backend request, and a preview must look the same every time regardless of which
 * app happens to be open. Everything else — markup, grouping, hover, collapse — is the live
 * component below, which never forks.
 */
const specimenEntry = (namespace: string, version: string, name: string): ICatalogEntry => ({
  id: `_ns_${namespace}_t_component_n_${name}_v_${version.replaceAll('.', '_')}`,
  reference: { namespace, name, version, type: 'component' },
  hasEditor: false,
});

const SPECIMEN_COMPONENTS: readonly ICatalogEntry[] = [
  ...['heroBanner', 'productCard', 'reviewStars'].map((name) => specimenEntry('acme-ui', '1.2.0', name)),
  ...['cartButton', 'checkoutForm'].map((name) => specimenEntry('acme-shop', '2.1.0', name)),
];

function Palette() {
  const previewMode = useIsPreviewMode();
  const self = useComponent().reference;
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const di = useDi(DI_CONTAINER_TOKEN);
  // LAYOUTS: published pages under /_layouts/ — embedded live by a unit node, not copied
  const pages = useServerAction({ token: listPagesToken, input: {}, ...(previewMode ? { start: EServerActionStart.START_MANUAL } : {}) });
  const layouts = !previewMode && pages.isSuccess() && pages.serverData.ok
    ? pages.serverData.pages.filter((p) => p.livePattern?.startsWith(LAYOUTS_PREFIX))
    : [];
  // the catalog in hand names the blocks a TEXT paste builds with — told once, workbench-wide
  useEffect(() => {
    if (catalog.isSuccess() && catalog.serverData.ok) publishVocabulary(di, catalog.serverData.components);
  }, [catalog, di]);
  // the palette acts on the picked PLACE (insertion point / selection), and the place lives in
  // the session where the pick happened — the selection anchor, immune to hover switching the
  // active canvas while the pointer travels here
  const { session, state } = useSelectionEditingSession();
  const collapsed = useLocalStorageKey<string[]>(COLLAPSED_KEY, []);
  const [preview, setPreview] = useState<IPreviewTarget | null>(null);
  // the bottom-right corner of the hovered row — where the pending-insert tooltip hangs
  const [hintAt, setHintAt] = useState<{ right: number; bottom: number } | null>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dropPreview = () => {
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
    previewTimer.current = null;
    setPreview(null);
    setHintAt(null);
  };
    // a preview outlives neither the panel nor a scroll of the list: it is placed once, in window
    // coordinates, and a row that moved under it would leave it pointing at nothing
  useEffect(() => () => {
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
  }, []);

  if (!previewMode) {
    if (catalog.isLoading()) return <div className="palette palette__loading">Loading catalog…</div>;
    if (catalog.isError()) {
      return <div className="palette palette__error">catalog failed: {catalog.serverError.code}</div>;
    }
    if (!catalog.isSuccess()) return null;
    if (!catalog.serverData.ok) {
      return <div className="palette palette__error">catalog failed: {catalog.serverData.code}</div>;
    }
  }

  const components: readonly ICatalogEntry[] = previewMode
    ? SPECIMEN_COMPONENTS
    : (catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : []);

  /** a layout node carries no settings and no module of its own — it expands on the server */
  const insertLayout = (name: string) => {
    if (!session.snapshot().doc) return;
    session.insertNode(unitReference(name), {});
  };

  const insert = async (full: string) => {
    if (!session.snapshot().doc) return;
    const loaded: { module?: unknown } | undefined = holder.loadModule
      ? await holder.loadModule(full)
      : holder.getModule(full);
    const mod = loaded?.module as IComponentModuleShape | undefined;
    const settings = mod?.defaultSettings ? mod.defaultSettings() : {};
    session.insertNode(full, settings);
  };

  // a specimen shows every branch open and remembers nothing: the collapse state is the REAL
  // workbench's arrangement, and a preview must neither read nor write it
  const isCollapsed = (branch: string) => !previewMode && collapsed.value.includes(branch);
  const toggleBranch = (branch: string) => {
    dropPreview();
    if (previewMode) return;
    collapsed.setValue(isCollapsed(branch)
      ? collapsed.value.filter((name) => name !== branch)
      : [...collapsed.value, branch]);
  };

  // a block's OWN library may ship a root module (the catalog marks one), and that root is who
  // knows how to render its blocks — a provider on another binding is hosted through it
  const libraryRootOf = (component: ICatalogEntry) => components.find((entry) => entry.isRoot
      && entry.reference.namespace === component.reference.namespace
      && entry.reference.version === component.reference.version)?.id;

  const armPreview = (component: ICatalogEntry, row: HTMLElement) => {
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
    // a preview is DECLARED on the editor facet; without one there is nothing to load and
    // nothing to show, so the pointer costs nothing here
    if (!component.hasEditor) return;
    const { top, left, right } = row.getBoundingClientRect();
    previewTimer.current = setTimeout(
      () => setPreview({
        reference: component.id,
        hasEditor: component.hasEditor,
        libraryRoot: libraryRootOf(component),
        anchor: { top, left, right },
      }),
      PREVIEW_DELAY_MS,
    );
  };

  // The place picked in the preview ("+" on a slot) is what an insert needs: without one there is
  // nowhere to put a block, so the rows offer nothing but themselves. Picking is the preview's
  // job, which keeps a single insertion path instead of two competing ones.
  const point = state.insertionPoint;
  // one branch per provider namespace at a version — the shape a page author thinks in
  const groups = new Map<string, ICatalogEntry[]>();
  for (const component of components) {
    // a page ROOT is not a block: it is what a page names as its own root, it takes the tree as
    // a prop and can never be someone's child. The build marks it; the palette skips it.
    if (component.isRoot) continue;
    const branch = `${component.reference.namespace}@${component.reference.version}`;
    groups.set(branch, [...(groups.get(branch) ?? []), component]);
  }

  // the place speaks the preview's own relative words ("add before heading") — a raw node id
  // answers a question nobody asked; the fallback covers points picked without a label
  const placeWords = point ? (point.label ?? `insert into ${point.parentId}`) : '';

  // Always the same strip, whatever it says — a hint that appears and disappears would shift the
  // whole list under the pointer. The panel's own tab already says "Palette", so no title here.
  const hint = !state.doc
    ? 'Open a page draft to insert blocks'
    : point
      ? `Pick a block to ${placeWords}`
      : 'Press “+” in the preview to choose where a block goes';

  return (
  // dock-panel-flush: the panel's own padding goes away, so the waiting frame can run along
  // its inner edge instead of floating inside a gutter
    <div className={`palette dock-panel-flush${point ? ' palette--waiting' : ''}`}
         data-test-id="palette"
         data-palette-waiting={point ? `${point.parentId}:${point.slot}` : undefined}
         onScroll={dropPreview}>
      {!state.inspecting && (
        <div className="palette__warning"
             data-test-id="palette-warning"
             data-palette-warning>
          <span aria-hidden="true">⚠</span>
          <span>The inspector is off — turn it back on in the preview to add anything</span>
        </div>
      )}
      <div className="palette__hint"
           data-test-id="palette-hint"
           data-palette-hint={state.doc ? (point ? 'pick-component' : 'pick-place') : 'no-draft'}>{hint}</div>
      <ul className="palette__tree">
        {layouts.length > 0 && (
          <li className="palette__branch"
              data-branch="layouts"
              data-collapsed={isCollapsed('layouts') || undefined}>
            <button type="button"
                    className="palette__branch-title"
                    data-test-id="palette-branch-toggle"
                    data-action="toggle-branch"
                    aria-expanded={!isCollapsed('layouts')}
                    onClick={() => toggleBranch('layouts')}>
              <span className="palette__chevron"
                    aria-hidden="true">
                <svg viewBox="0 0 10 10">
                  <path d="M3 1.5L6.5 5L3 8.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6" />
                </svg>
              </span>
              layouts
            </button>
            {!isCollapsed('layouts') && (
              <ul className="palette__leaves">
                {layouts.map((p) => (
                  <li key={p.name}
                      className="palette__item"
                      data-test-id="palette-layout-row"
                      data-layout={p.name}
                      onClick={point
                        ? () => {
                          dropPreview();
                          insertLayout(p.name);
                        }
                        : undefined}>
                    <span className="palette__name">layout · {p.name}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        )}
        {[...groups].map(([branch, components]) => (
          <li key={branch}
              className="palette__branch"
              data-branch={branch}
              data-collapsed={isCollapsed(branch) || undefined}>
            <button type="button"
                    className="palette__branch-title"
                    data-test-id="palette-branch-toggle"
                    data-action="toggle-branch"
                    aria-expanded={!isCollapsed(branch)}
                    onClick={() => toggleBranch(branch)}>
              <span className="palette__chevron"
                    aria-hidden="true">
                <svg viewBox="0 0 10 10">
                  <path d="M3 1.5L6.5 5L3 8.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6" />
                </svg>
              </span>
              {branch}
            </button>
            {!isCollapsed(branch) && (
              <ul className="palette__leaves">
                {components.map((c) => (
                  // with a place waiting, the ROW is the trigger — the words of the pending
                  // insert follow the pointer as a tooltip instead of taking room in the row
                  <li key={c.id}
                      className="palette__item"
                      data-test-id="palette-item-row"
                      data-component={c.id}
                      data-has-editor={c.hasEditor}
                      onMouseEnter={(e) => {
                        const { right, bottom } = e.currentTarget.getBoundingClientRect();
                        setHintAt({ right, bottom });
                        armPreview(c, e.currentTarget);
                      }}
                      onMouseLeave={dropPreview}
                      onClick={point
                        ? () => {
                          dropPreview();
                          void insert(c.id);
                        }
                        : undefined}>
                    <span className="palette__name">{c.reference.name}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {/* always rendered: the preview application lives as long as the panel, and a new row
            only hands it a new tree (ADR-0034) */}
      <ComponentPreview target={preview} />
      {/* The pending insert's words, hung off the hovered row. In a PORTAL on the document body,
            like the preview bubble: inside the row the dock frame clips them at the panel's edge.
            The scope host carries the module class the css is built against (componentPreview). */}
      {point && hintAt && createPortal(
        <div className={moduleScopeClass(self)}
             style={{ display: 'contents' }}>
          <div className="palette__insert-tip"
               data-test-id="palette-insert-tip"
               data-insert-tip
               style={{ top: `${hintAt.bottom}px`, left: `${hintAt.right}px` }}>
            {placeWords}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

export default defineComponentModule({
  Component: Palette,
  defaultSettings() {
    return {};
  },
});
