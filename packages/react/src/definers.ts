import type { IModuleTreeNode } from '@distrojs/core';
import type { ISsrRenderChannel } from '@distrojs/runtime/client';
import type { FC } from 'react';

export interface IWithComponent<T = {}> {
  readonly Component: FC<T>;
}

export interface IComponentModule<TSettings> extends IWithComponent {
  readonly defaultSettings: () => TSettings;
}

export interface IEditorModule extends IWithComponent {
  /**
   * What the editor shows when someone wants to SEE this block before placing it (the palette's
   * hover preview). Optional: without it the editor renders the component facet itself, seeded
   * with its own `defaultSettings()`, which is right for a block that stands on its own.
   *
   * Write one when a bare block says nothing — it needs children, a surrounding composition, or
   * services from the application's own DI. Then this is the specimen: whatever it renders IS
   * the preview.
   */
  readonly PreviewComponent?: FC;
}

export interface IFallbackModule<TSettings> extends IComponentModule<TSettings> {
}

// NO di prop (SSR epic): the container is born INSIDE the Component —
// `useState(() => createAppContainer(...))` — so the same code path serves browser and server,
// and a cached server isolate gets a fresh container per request for free.
export interface IRootComponentProps {
  moduleTreeNode: IModuleTreeNode;
  // stamped by the ssr module during a server render, absent in the browser;
  // the root passes the WHOLE props object into createAppContainer so the channel rides along
  readonly ssrChannel?: ISsrRenderChannel;
}

// The ROOT component module: an ordinary component facet whose Component is the page
// tree's root (chrome around the tree; DI is born inside it). There is NO browser-mount member —
// mounting lives in the module's SCRIPT facet (`startAndMount()` from @distrojs/runtime/react,
// or a custom facet body); the ssr facet renders this same Component into #root.
export interface IRootComponentModule {
  Component: FC<IRootComponentProps>;
}

export function defineRootComponentModule(module: IRootComponentModule) {
  return module;
}

export function defineComponentModule<TSettings>(module: IComponentModule<TSettings>) {
  return module;
}

export function defineEditorModule(module: IEditorModule) {
  return module;
}

export function defineFallbackModule<TSettings>(module: IFallbackModule<TSettings>) {
  return module;
}

export type { IWithChildren } from './commonModels';
