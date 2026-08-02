import { IModule, MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { useDi } from '@distrojs/react/di';


export function useModule<T>(reference: string): T {
  // TODO: validate provider
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const moduleValue = holder.getModule(reference);

  if (!moduleValue) {
    // not loaded yet → if the holder can load on demand, kick it off and SUSPEND (throw the cached
    // promise; the loader dedups so it's stable across re-renders). The nearest <Suspense> shows its
    // fallback until it settles, then re-renders with the IModule. This is the lazy/dynamic path.
    if (holder.loadModule) {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol: throw the promise
      throw holder.loadModule(reference);
    }
    throw new Error(`Cannot find module [${reference}]`);
  }

  // A safely-loaded module carries its failure as data (load/exec error). Re-throw it so the
  // nearest ComponentErrorHandler isolates this subtree and renders the fallback with the cause.
  if (moduleValue.error) {
    throw moduleValue.error;
  }

  const clientModule = moduleValue as IModule<T>;

  if (!clientModule.module) {
    throw new Error(`Cannot find module content for [${reference}]`);
  }

  return clientModule.module;
}
