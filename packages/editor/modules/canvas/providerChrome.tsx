// The CANVAS TOOLS: a cog in the corner of the stage that opens what the author may want at hand
// over the page — the page's own settings, and the STANDING CONTROLS blocks bring (i18n's language
// being edited, a theme's pick for the canvas). Folded by default: the overlay belongs to the page.
//
// A block brings a control when its module says so (`editorChrome`, implied by `provides`) and its
// editor facet exists: the facet is mounted here with `placement: chrome` and the node's settings
// as `subject`, through the same mount the settings use for forms. The blocks of the project's
// prefabs count too — the site's theme lives in its theme prefab. The canvas knows no provider.
import { useEffect, useMemo, useState } from 'react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useComponent, useDi, useLocalStorageKey } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import type { ICatalogEntry, IModuleTreeNodeDoc } from '@mosetta/content';
import { listComponentsToken } from '../content/contentCommon';
import { hostedPage } from '../content/mountedTree';
import { useMountedTree } from '../content/useMountedTree';
import { formRootOf } from '../content/formRoot';
import { ensureRefsEditing } from '../content/refsEditing';
import { useProjectPrefabs } from '../content/projectPrefabs';

/** whether the tools are unfolded — an arrangement of the author's, like the palette's folds */
const TOOLS_OPEN_KEY = 'mosetta-editor:canvas-tools-open';

interface IChromeNode {
  readonly id: string;
  readonly reference: string;
  readonly settings: Record<string, unknown>;
}

function ProviderChrome({ node, rootReference }: { node: IChromeNode; rootReference: string }) {
  // the node is rebuilt on every render of the tools: the mount follows what it IS
  const subject = JSON.stringify(node.settings);
  const spec = useMemo(() => ({
    rootReference,
    tree: hostedPage(rootReference, [{
      id: `chrome-${node.id}`,
      reference: node.reference.replace('_t_component_', '_t_editor_'),
      settings: { placement: 'chrome', subject: node.settings },
      children: [],
    }]),
  }), [node.id, node.reference, subject, rootReference]);
  const { ref, failed } = useMountedTree(spec);
  if (failed) return null;
  return <div ref={ref}
              className="canvas-view__chrome-item"
              data-provider-chrome={node.id} />;
}

/** every node of the tree, the blocks of the prefabs it places included (with their expanded ids) */
function nodesWithPrefabs(doc: IModuleTreeNodeDoc, treeOf: (reference: string) => IModuleTreeNodeDoc | null): IChromeNode[] {
  const out: IChromeNode[] = [];
  const walk = (node: IModuleTreeNodeDoc, prefix: string) => {
    out.push({ id: `${prefix}${node.id}`, reference: node.reference, settings: node.settings ?? {} });
    const tree = prefix ? null : treeOf(node.reference);
    for (const inner of tree?.children ?? []) walk(inner, `${node.id}/`);
    for (const child of node.children ?? []) walk(child, prefix);
  };
  walk(doc, '');
  return out;
}

const CogIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <circle cx="8"
            cy="8"
            r="4.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4" />
    <circle cx="8"
            cy="8"
            r="1.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3" />
    <path d="M13.2 8.0L14.8 8.0M11.7 11.7L12.8 12.8M8.0 13.2L8.0 14.8M4.3 11.7L3.2 12.8M2.8 8.0L1.2 8.0M4.3 4.3L3.2 3.2M8.0 2.8L8.0 1.2M11.7 4.3L12.8 3.2"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round" />
  </svg>
);

export function CanvasTools({ doc, onPageSettings }: {
  doc: IModuleTreeNodeDoc;
  /** opens the page's own settings; null where there are none (a prefab) */
  onPageSettings: (() => void) | null;
}) {
  const di = useDi(DI_CONTAINER_TOKEN);
  const self = useComponent().reference;
  const [, setLoads] = useState(0);
  const refs = ensureRefsEditing(di);
  // a module the realm was loading arrived — a control may have appeared
  useEffect(() => refs.subscribe(() => setLoads((n) => n + 1)), [refs]);
  const open = useLocalStorageKey<boolean>(TOOLS_OPEN_KEY, false);
  const project = useProjectPrefabs();
  // shares the palette's and the settings panel's cache entry — no extra request
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : [];
  const chromes = nodesWithPrefabs(doc, (reference) => project.treeOf(reference)?.doc ?? null).filter((node) => {
    const declared = refs.declarations(node.reference);
    return (declared?.provides || declared?.editorChrome) && components.find((c) => c.id === node.reference)?.hasEditor;
  });
  if (!onPageSettings && !chromes.length) return null;
  return (
    <div className="canvas-view__tools"
         data-test-id="canvas-tools">
      <button type="button"
              className="canvas-view__tools-toggle"
              data-test-id="canvas-tools-toggle"
              aria-expanded={open.value}
              aria-label="Canvas tools"
              data-tooltip={open.value
                ? 'Hide the canvas tools'
                : 'Canvas tools: the page’s settings and what its blocks offer here — the language being edited, the theme shown'}
              onClick={() => open.setValue(!open.value)}>
        {CogIcon}
      </button>
      {open.value ? (
        <div className="canvas-view__chrome"
             data-test-id="canvas-provider-chrome">
          {onPageSettings ? (
            <button type="button"
                    className="canvas-view__chrome-item canvas-view__chrome-button"
                    data-test-id="canvas-page-settings"
                    data-tooltip="The page’s own settings: its title, description, cover, server rendering"
                    onClick={onPageSettings}>
              Page settings
            </button>
          ) : null}
          {chromes.map((node) => (
            <ProviderChrome key={node.id}
                            node={node}
                            rootReference={formRootOf(components, node.reference, self)} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
