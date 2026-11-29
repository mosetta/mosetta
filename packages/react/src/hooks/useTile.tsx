import { ILoadedTile, TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { useDi } from './di';
import { ReactBindingError } from '../errors';


export function useTile<T>(reference: string): T {
  const holder = useDi(TILES_HOLDER_TOKEN);
  const moduleValue = holder.getModule(reference);

  if (!moduleValue) {
    // not loaded yet → if the holder can load on demand, kick it off and SUSPEND (throw the cached
    // promise; the loader dedups so it's stable across re-renders). The nearest <Suspense> shows its
    // fallback until it settles, then re-renders with the ILoadedTile. This is the lazy/dynamic path.
    if (holder.loadModule) {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol: throw the promise
      throw holder.loadModule(reference);
    }
    throw new ReactBindingError({
      appErrorType: 'REACT_TILE_NOT_FOUND',
      message: `Cannot find module [${reference}]`,
      details: { reference },
    });
  }

  // A safely-loaded module carries its failure as data (load/exec error). Re-throw it so the
  // nearest ComponentErrorHandler isolates this subtree and renders the fallback with the cause.
  if (moduleValue.error) {
    throw moduleValue.error;
  }

  const clientModule = moduleValue as ILoadedTile<T>;

  if (!clientModule.module) {
    throw new ReactBindingError({
      appErrorType: 'REACT_TILE_EMPTY',
      message: `Cannot find module content for [${reference}]`,
      details: { reference },
    });
  }

  return clientModule.module;
}
