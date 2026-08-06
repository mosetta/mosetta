import { SingleDiToken } from '@distrojs/di';
import { IModule } from './module';
import type { ISsrRenderChannel } from './headWriter';

export interface IModulesHolder {
  // sync accessor for an already-loaded module (its failure, if any, travels in IModule.error)
  getModule(moduleId: string): IModule;
  // unified safe loader — always resolves to an IModule ({module} or {error}); used for dynamic/lazy
  // loads on top of the same mechanism the initial bootstrap uses. Optional: a holder may be preload-only.
  loadModule?(moduleId: string, providerBase?: string): Promise<IModule>;
}

export const MODULES_HOLDER_TOKEN = new SingleDiToken<IModulesHolder>('MODULES_HOLDER_TOKEN');

/**
 * What the HOST that mounted this application handed over, under string names (IMountOptions.host).
 * Data and callbacks — never tokens (an object of one package) and never a framework's context
 * (visible only to what renders in the same one): a host and what it hosts may be written in
 * different bindings. Empty for a page's own boot; the editor's inspector puts a settings draft
 * here, and the binding's own hook is a thin reader over it.
 */
export const HOST_CONTRACTS_TOKEN = new SingleDiToken<Readonly<Record<string, unknown>>>('HOST_CONTRACTS_TOKEN');

// The per-request ssr render channel AS DATA: createAppContainer always registers it
// (null in the browser) so lazily-wired slices (useServerAction) can flip their server wiring
// without the ROOT knowing about any optional feature. Zero feature code lives behind this token.
export const SSR_RENDER_CHANNEL_TOKEN = new SingleDiToken<ISsrRenderChannel | null>('SSR_RENDER_CHANNEL_TOKEN');
