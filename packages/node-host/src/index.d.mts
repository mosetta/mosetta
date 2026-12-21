import { createLoader, WorkerdLoader as Loader, type ILoaderOptions } from '@mosetta/isolate/loader';
export { resolveEngine, type TIsolateEngine } from '@mosetta/isolate/loader';
export { createPublicFetch } from './publicFetch.mjs';

export type TMosettaLoaderOptions = Omit<ILoaderOptions, 'bindingType' | 'bindingMethods' | 'siteOf' | 'flushBindings'>;
export declare class WorkerdLoader extends Loader {
  constructor(options?: Omit<TMosettaLoaderOptions, 'engine'> & { engine?: 'workerd' });
}
export declare function createMosettaLoader(options?: TMosettaLoaderOptions): ReturnType<typeof createLoader>;
