import type { IModuleTreeNode } from '@distrojs/core';
import type { ISsrRenderChannel } from '@distrojs/runtime/client';
import type { FC } from 'react';

export interface IWithComponent<T = {}> {
  readonly Component: FC<T>;
}

export interface IComponentModule<TSettings> extends IWithComponent {
  readonly defaultSettings: () => TSettings;
}

export interface IEditorModule extends IWithComponent {}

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
