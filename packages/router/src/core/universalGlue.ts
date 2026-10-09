// THE universal glue: embedded in the RUNNER and composed as `index.js` with every
// verdict's modules map — never fetched, never named in verdicts. It can be this small because
// every module kind carries its own aspect and DEFAULT-exports fetch; the only jobs
// left are adapting that export to the Worker Loader entry shape and guarding the boundary:
// whatever escapes the monolith becomes a loud 500 error JSON.
export const UNIVERSAL_GLUE_SOURCE = `import module from './module.js';
// the page's document rides as a module beside the code (a dynamic worker's env is bounded):
// imported once per isolate, absent in an isolate that has none (the router, an action)
let page;
const pageOf = () => (page ??= import('./page.js').then((m) => m.default, () => undefined));
export default {
  async fetch(request, env) {
    try {
      const doc = await pageOf();
      return await module.fetch(request, doc === undefined ? env : { ...env, PAGE: doc });
    } catch (e) {
      return new Response(
        JSON.stringify({ error: { code: 'ISOLATE_FAILED', message: String((e && e.message) || e) } }),
        { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }
  },
};
`;
