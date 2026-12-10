// The CANVAS CONTROLS: what the author may want at hand over the page — the page's own settings,
// and the STANDING CONTROLS blocks bring (i18n's language being edited, a theme's pick for the
// canvas) — each behind its own button of the canvas bar: pressed, the control's card opens in
// the stage's corner; pressed again, it folds. The overlay belongs to the page.
//
// A block brings a control when its module says so (`editorChrome`, implied by `provides`) and its
// editor facet exists: the facet is mounted here with `placement: chrome` and the node's settings
// as `subject`, through the same mount the settings use for forms. The blocks of the project's
// prefabs count too — the site's theme lives in its theme prefab. The canvas knows no provider.
// A provider brings one control per address, not per node (chromeNodes.ts).
import { ReactElement, ReactNode, useEffect, useMemo, useState } from 'react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useComponent, useDi } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import type { ICatalogEntry, IBlueprintNodeDoc } from '@mosetta/content';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { listComponentsToken } from '../content/contentCommon';
import { hostedPage, hostFallbackOf } from '../content/mountedTree';
import { useMountedTree } from '../content/useMountedTree';
import { editorFacetRef, findCatalogEntry, formRootOf } from '../content/formRoot';
import { ensureRefsEditing } from '../content/refsEditing';
import { ChromeNodeSelector } from './chromeNodes';
import type { IChromeNode } from './chromeNodes';
import { useProjectPrefabs } from '../content/projectPrefabs';

function ProviderChrome({ node, rootReference }: { node: IChromeNode; rootReference: string }) {
  const fallback = hostFallbackOf(useComponent().reference);
  // the node is rebuilt on every render of the tools: the mount follows what it IS
  const subject = JSON.stringify(node.settings);
  const spec = useMemo(() => ({
    rootReference,
    tree: hostedPage(rootReference, [{
      id: `chrome-${node.id}`,
      reference: editorFacetRef(node.reference),
      settings: { placement: 'chrome', subject: node.settings, subjectId: node.id },
      children: [],
    }], fallback),
  }), [node.id, node.reference, subject, rootReference, fallback]);
  const { ref, failed } = useMountedTree(spec);
  if (failed) return null;
  return <div ref={ref}
              className="canvas-view__chrome-item"
              data-provider-chrome={node.id} />;
}

/** every node of the tree, the blocks of the prefabs it places included (with their expanded ids) */
function nodesWithPrefabs(doc: IBlueprintNodeDoc, treeOf: (reference: string) => IBlueprintNodeDoc | null): IChromeNode[] {
  const out: IChromeNode[] = [];
  const walk = (node: IBlueprintNodeDoc, prefix: string) => {
    out.push({ id: `${prefix}${node.id}`, reference: node.reference, settings: node.settings ?? {} });
    const tree = prefix ? null : treeOf(node.reference);
    for (const inner of tree?.children ?? []) walk(inner, `${node.id}/`);
    for (const child of node.children ?? []) walk(child, prefix);
  };
  walk(doc, '');
  return out;
}

const GlobeIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <circle cx="8"
            cy="8"
            r="5.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4" />
    <path d="M2.2 8h11.6M8 2.2c-2 2.2-2 9.4 0 11.6M8 2.2c2 2.2 2 9.4 0 11.6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2" />
  </svg>
);

const PaletteIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6c1 0 1.4-.6 1.1-1.3-.4-.9.2-1.7 1.2-1.7h1.2A2.3 2.3 0 0 0 13.8 8.5 5.8 5.8 0 0 0 8 2.2z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
    <circle cx="5.6"
            cy="7"
            r="1"
            fill="currentColor" />
    <circle cx="8"
            cy="5.2"
            r="1"
            fill="currentColor" />
    <circle cx="10.6"
            cy="6.6"
            r="1"
            fill="currentColor" />
  </svg>
);

const SlidersIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
    <circle cx="6"
            cy="4.5"
            r="1.5"
            fill="#ffffff"
            stroke="currentColor"
            strokeWidth="1.3" />
    <circle cx="10.5"
            cy="8"
            r="1.5"
            fill="#ffffff"
            stroke="currentColor"
            strokeWidth="1.3" />
    <circle cx="5"
            cy="11.5"
            r="1.5"
            fill="#ffffff"
            stroke="currentColor"
            strokeWidth="1.3" />
  </svg>
);

/** the page's own settings: a sheet with its lines */
export const PageSettingsIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M4 2.5h5.5L12.5 5.5V13.5H4z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
    <path d="M9.5 2.5v3h3M6 8.5h4.5M6 10.8h4.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3" />
  </svg>
);

const shortName = (reference: string): string => parseBlueprintRef(reference)?.tile ?? reference;

/**
 * A control's glyph and words for the bar, by what its module is: the canvas knows no provider,
 * but a language and a theme are what blocks bring today, and a globe and a palette read at
 * once; anything else wears sliders and its own name.
 */
export function chromeFaceOf(node: IChromeNode): { icon: ReactNode; label: string } {
  const name = shortName(node.reference);
  if (/^(i18n|lang|languages?)$/i.test(name)) return { icon: GlobeIcon, label: 'The language being edited' };
  if (/^theme/i.test(name)) return { icon: PaletteIcon, label: 'The theme shown on this canvas' };
  return { icon: SlidersIcon, label: `The ${name} controls` };
}

/**
 * The standing controls of the document's blocks (the prefabs it places included), each with the
 * root to mount its facet under. Recomputed as modules arrive — a control may appear late.
 */
export function useChromeNodes(doc: IBlueprintNodeDoc | null): { chromes: readonly IChromeNode[]; rootOf: (node: IChromeNode) => string } {
  const di = useDi(DI_CONTAINER_TOKEN);
  const self = useComponent().reference;
  const [, setLoads] = useState(0);
  const refs = ensureRefsEditing(di);
  // a module the realm was loading arrived — a control may have appeared
  useEffect(() => refs.subscribe(() => setLoads((n) => n + 1)), [refs]);
  const project = useProjectPrefabs();
  // shares the pages view's and the picker's cache entry — no extra request
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : [];
  const chromes = doc
    ? ChromeNodeSelector.select(
      nodesWithPrefabs(doc, (reference) => project.treeOf(reference)?.doc ?? null),
      (reference) => refs.declarations(reference),
      (reference) => findCatalogEntry(components, reference)?.hasEditor === true,
    )
    : [];
  return { chromes, rootOf: (node) => formRootOf(components, node.reference, self) };
}

/** the open control's card, in the stage's corner */
export function ChromeCard({ node, rootReference }: { readonly node: IChromeNode; readonly rootReference: string }): ReactElement {
  return (
    <div className="canvas-view__chrome"
         data-test-id="canvas-provider-chrome"
         data-chrome-open={node.id}>
      <ProviderChrome node={node}
                      rootReference={rootReference} />
    </div>
  );
}
