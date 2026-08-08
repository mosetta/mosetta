import { IProvidedChild, ProvideChildren } from '@distrojs/react/context';
import { ProvideComponent } from '@distrojs/react/context';
import { ProvideSettings } from '@distrojs/react/context';
import { PREVIEW_CONTRACT, ProvidePreview } from '@distrojs/react/context';
import { inheritedServerRenderContext, ServerRenderScope, useServerRenderGate } from '@distrojs/react/context';
import { IComponentModule } from '../definers';
import { ComponentErrorHandler } from './ComponentErrorHandler';
import { memo, Suspense, useMemo } from 'react';
import { IModuleReference, IWithModuleTreeNode } from '@distrojs/core';
import { useModule } from '../hooks/useModule';
import { IWithDi } from '@distrojs/di';
import { ProvideClient } from '@distrojs/react/context';
import { ProvideDi, useDi } from '@distrojs/react/di';
import { HOST_CONTRACTS_TOKEN } from '@distrojs/runtime/client';
import type { ReactNode } from 'react';

enum EModuleNameTokens {
  NAMESPACE = '_ns_',
  MODULE_TYPE = '_t_',
  MODULE_NAME = '_n_',
  MODULE_VERSION = '_v_',
}

enum EModuleNameRegexTokens {
  MODULE_NAME = 'moduleName',
  MODULE_TYPE = 'moduleType',
  MODULE_VERSION = 'version',
  MODULE_NAMESPACE = 'moduleNamespace',
}

const MODULE_NAME_REGEX = new RegExp([
  '^',
  `${EModuleNameTokens.NAMESPACE}(?<${EModuleNameRegexTokens.MODULE_NAMESPACE}>.+)`,
  `${EModuleNameTokens.MODULE_TYPE}(?<${EModuleNameRegexTokens.MODULE_TYPE}>.+)`,
  `${EModuleNameTokens.MODULE_NAME}(?<${EModuleNameRegexTokens.MODULE_NAME}>.+)`,
  `${EModuleNameTokens.MODULE_VERSION}(?<${EModuleNameRegexTokens.MODULE_VERSION}>.+)`,
  '$',
].join(''));


/**
 * The tree node's identity in the DOM, carried by the scope host of every rendered node.
 * The editor's preview agent hit-tests and measures through it (`closest('[data-distro-node]')`);
 * integration tests address nodes by it too.
 *
 * Emitted ALWAYS, not only under preview: the preview flag is a browser-side realm mark, so a
 * conditional attribute would make the client's first render disagree with the server's HTML and
 * break hydration. The cost is one short attribute per node.
 *
 * The host is `display: contents`, so it generates no box of its own — a reader wanting geometry
 * measures the CONTENTS (a Range over the element), not the element.
 */
export const NODE_ID_ATTRIBUTE = 'data-distro-node';

/**
 * The class a module's own css is scoped by — the one the scope host below carries.
 *
 * Needed by any module that renders part of itself OUTSIDE its own subtree: a portal (an overlay,
 * a popover, anything that must escape a scrolling panel) lands somewhere else in the document,
 * where `.<reference> .thing` no longer matches and the markup arrives with no styles at all.
 * Wrap what the portal renders in an element carrying this, and the module's css applies again.
 */
export function moduleScopeClass({ namespace, name, type, version }: IModuleReference): string {
  return [
    EModuleNameTokens.NAMESPACE, namespace,
    EModuleNameTokens.MODULE_TYPE, type,
    EModuleNameTokens.MODULE_NAME, name,
    EModuleNameTokens.MODULE_VERSION, version,
  ].join('');
}

function parseReference(reference: string): IModuleReference {
  const tokens = MODULE_NAME_REGEX.exec(reference)?.groups;

  if (!tokens) {
    throw new Error(`Invalid module reference: ${reference}`);
  }

  return {
    namespace: tokens[EModuleNameRegexTokens.MODULE_NAMESPACE],
    name: tokens[EModuleNameRegexTokens.MODULE_NAME],
    version: tokens[EModuleNameRegexTokens.MODULE_VERSION],
    type: tokens[EModuleNameRegexTokens.MODULE_TYPE],
  };
}

// Inner body: resolving the module (useModule) and rendering it both happen HERE, INSIDE the error
// boundary — so a failed module load (useModule throws its IModule.error) is isolated to this subtree
// exactly like a render-time error, and falls back instead of crashing the app.
function ModuleTreeNodeBody({ moduleTreeNode }: IWithModuleTreeNode) {
  const module = useModule<IComponentModule<unknown>>(moduleTreeNode.reference);
  const Component = module.Component;

  if (!Component.displayName) {
    Component.displayName = moduleTreeNode.reference;
  }

  const children = useMemo(() => (moduleTreeNode.children ?? []).map<IProvidedChild>(childComponent => {
    return {
      // eslint-disable-next-line no-use-before-define -- recursive tree renderer
      child: <ModuleTreeNodeRenderer key={childComponent.id}
                                     moduleTreeNode={childComponent}/>,
      slot: childComponent.slot ?? 'default',
    };
  }), [moduleTreeNode]);

  return (
    <ProvideChildren ownerId={moduleTreeNode.id}
                     providedChildren={children}>
      <ProvideSettings settings={moduleTreeNode.settings}>
        {/* layout-neutral scope host: module CSS is prefixed with `.<reference>` */}
        <div className={moduleTreeNode.reference}
             {...{ [NODE_ID_ATTRIBUTE]: moduleTreeNode.id }}
             style={{ display: 'contents' }}>
          <Component />
        </div>
      </ProvideSettings>
    </ProvideChildren>
  );
}

/**
 * MEMOIZED, and that is the whole reason a live tree update is affordable. A content edit builds
 * new objects only along the path to the node it touches (see the content model's tree ops) — every
 * other subtree keeps its identity, so an unchanged node here gets the very same prop and is
 * skipped entirely, together with everything under it. Without this, re-rendering the root would
 * walk the page: siblings of the edited node, and every top-level branch, would render again for
 * a keystroke that has nothing to do with them.
 *
 * Contexts are unaffected — memo never blocks a context update from reaching its consumers.
 */
export const ModuleTreeNodeRenderer = memo(function ModuleTreeNodeRenderer({ moduleTreeNode }: IWithModuleTreeNode) {
  // effective-ssr gate (SSR epic stage 4): during the hydration MIRROR PASS a node the server
  // did not render is a HOLE (null) — the first client render reproduces the server's HTML, so
  // hydrateRoot is safe unconditionally; after mount holes fill in. The same gate prunes the
  // SERVER render to exactly the verdict's closure. Checked BEFORE useModule — a hole's module
  // is not even in the server holder.
  const { hole, rendered } = useServerRenderGate(moduleTreeNode as { ssr?: unknown });
  if (hole) return null;
  // reference is known from the tree node (no module load needed), so ProvideComponent + the boundary
  // + Suspense are in place BEFORE we resolve the module. Error boundary OUTSIDE Suspense: a load/render
  // *error* → fallback; a not-yet-loaded module *suspends* (useModule throws the load promise) → Suspense.
  return <inheritedServerRenderContext.Provider value={rendered}>
    <ProvideComponent reference={parseReference(moduleTreeNode.reference)}>
      <ComponentErrorHandler>
        <Suspense fallback={<></>}>
          <ModuleTreeNodeBody moduleTreeNode={moduleTreeNode} />
        </Suspense>
      </ComponentErrorHandler>
    </ProvideComponent>
  </inheritedServerRenderContext.Provider>;
});

// The flag's SECOND door — per application, not per window: a host that mounted this tree as a
// specimen (the palette's bubble) says so through its contracts, and the same ProvidePreview
// turns on for this one application while the rest of the document stays live.
function HostPreviewGate({ children }: { children: ReactNode }) {
  const contracts = useDi(HOST_CONTRACTS_TOKEN);
  if (contracts?.[PREVIEW_CONTRACT] !== true) return <>{children}</>;
  return <ProvidePreview>{children}</ProvidePreview>;
}

// memoized for the same reason as the node renderer: the root maps the page's children on every
// live update, and a branch whose node did not change must not be walked again
export const ModuleTreeRoot = memo(function ModuleTreeRoot({ di, moduleTreeNode }: IWithDi & IWithModuleTreeNode) {
  const tree = (
    <ProvideClient>
      <ProvideDi di={di}>
        <HostPreviewGate>
          <ServerRenderScope>
            <ModuleTreeNodeRenderer moduleTreeNode={moduleTreeNode} />
          </ServerRenderScope>
        </HostPreviewGate>
      </ProvideDi>
    </ProvideClient>
  );
  // preview realm: the preview shell sets the flag before bootstrap — the WHOLE tree
  // of the canvas iframe runs with useIsPreviewMode()===true
  const preview = typeof window !== 'undefined'
    && (window as { __distrojsPreview?: boolean }).__distrojsPreview === true;
  return preview ? <ProvidePreview>{tree}</ProvidePreview> : tree;
});
