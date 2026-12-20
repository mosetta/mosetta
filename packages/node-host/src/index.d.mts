import { WorkerdLoader as Loader, type ILoaderOptions } from '@mosetta/isolate/loader';
export { createPublicFetch } from './publicFetch.mjs';

export type TMosettaLoaderOptions = Omit<ILoaderOptions, 'bindingType' | 'bindingMethods' | 'siteOf' | 'flushBindings'>;
export declare class WorkerdLoader extends Loader {
  constructor(options: TMosettaLoaderOptions);
}
export declare function createMosettaLoader(options?: Omit<TMosettaLoaderOptions, 'binary' | 'sha256'>): WorkerdLoader;
