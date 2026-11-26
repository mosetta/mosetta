// Safe, shared module loader. The ONE mechanism for loading a module —
// used both by the initial bootstrap preload and by later dynamic loads. `load()` ALWAYS resolves
// to an ILoadedTile: { reference, module } on success, { reference, module: undefined, error } on
// failure — it NEVER rejects. So Promise.all over many loads can't blow up the app, and the React
// layer consumes the very same ILoadedTile shape. Results are cached per reference (dedup + reuse).
export function createTileLoader(moduleLoader, urlOf) {
  const pending = new Map(); // ref -> Promise<ILoadedTile> (in flight)
  const resolved = new Map(); // ref -> ILoadedTile (settled)

  function load(ref, providerBase) {
    const done = resolved.get(ref);
    if (done) return Promise.resolve(done);
    const inflight = pending.get(ref);
    if (inflight) return inflight;

    const p = Promise.resolve()
      .then(() => moduleLoader.import(urlOf(ref, providerBase)))
      .then(
        (ns) => ({ reference: ref, module: ns.default, error: undefined }),
        (error) => ({ reference: ref, module: undefined, error }),
      )
      .then((im) => {
        resolved.set(ref, im);
        pending.delete(ref);
        return im;
      });

    pending.set(ref, p);
    return p;
  }

  return {
    load, // (ref, providerBase?) => Promise<ILoadedTile> — always resolves
    get: (ref) => resolved.get(ref), // ILoadedTile | undefined — sync accessor for the holder
    // a settled FAILURE is forgotten, so the next load tries again (a later page asking for a
    // module the first one could not reach); a success stays
    forget: (ref) => {
      const done = resolved.get(ref);
      if (done && done.error) resolved.delete(ref);
    },
  };
}
