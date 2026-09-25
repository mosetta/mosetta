// A reference provider's STANDING CONTROL in the canvas corner: i18n's language switch. Found by
// what the page's blocks declare — a block whose module `provides` references and ships an editor
// facet gets it mounted here with `placement: chrome` (useEditorPlacement), through the same
// mount the settings panel uses for forms. The canvas knows nothing about any provider.
import { useEffect, useMemo, useState } from 'react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { useComponent, useDi } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import { treeNodes } from '@distrojs/runtime/client';
import type { IRefTreeNode } from '@distrojs/runtime/client';
import type { ICatalogEntry } from '@distrojs/content';
import { listComponentsToken } from '../content/contentCommon';
import { hostedPage } from '../content/mountedTree';
import { useMountedTree } from '../content/useMountedTree';
import { formRootOf } from '../content/formRoot';
import { ensureRefsEditing } from '../content/refsEditing';

function ProviderChrome({ nodeId, reference, rootReference }: { nodeId: string; reference: string; rootReference: string }) {
  const spec = useMemo(() => ({
    rootReference,
    tree: hostedPage(rootReference, [{
      id: `chrome-${nodeId}`,
      reference: reference.replace('_t_component_', '_t_editor_'),
      settings: { placement: 'chrome' },
      children: [],
    }]),
  }), [nodeId, reference, rootReference]);
  const { ref, failed } = useMountedTree(spec);
  if (failed) return null;
  return <div ref={ref}
              className="canvas-view__chrome-item"
              data-provider-chrome={nodeId} />;
}

export function ProviderChromes({ doc }: { doc: IRefTreeNode }) {
  const di = useDi(DI_CONTAINER_TOKEN);
  const self = useComponent().reference;
  const [, setLoads] = useState(0);
  const refs = ensureRefsEditing(di);
  // a module the realm was loading arrived — a provider may have appeared
  useEffect(() => refs.subscribe(() => setLoads((n) => n + 1)), [refs]);
  // shares the palette's and the settings panel's cache entry — no extra request
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : [];
  const providers = [...treeNodes(doc)].filter((node) => refs.declarations(node.reference)?.provides
    && components.find((c) => c.id === node.reference)?.hasEditor);
  if (!providers.length) return null;
  return (
    <div className="canvas-view__chrome"
         data-test-id="canvas-provider-chrome">
      {providers.map((node) => (
        <ProviderChrome key={node.id}
                        nodeId={node.id}
                        reference={node.reference}
                        rootReference={formRootOf(components, node.reference, self)} />
      ))}
    </div>
  );
}
