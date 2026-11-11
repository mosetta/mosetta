// THE universal glue: embedded in the RUNNER and composed as `index.js` with every
// instruction's modules map — never fetched, never named in instructions. It can be this small because
// every module kind carries its own aspect and DEFAULT-exports fetch; the only jobs
// left are adapting that export to the Worker Loader entry shape and guarding the boundary:
// whatever escapes the monolith becomes a loud 500 error JSON.
export const UNIVERSAL_GLUE_SOURCE = `import module from './module.js';
export default {
  async fetch(request, env, ctx) {
    try {
      return await module.fetch(request, env, ctx);
    } catch (e) {
      return new Response(
        JSON.stringify({ error: { code: 'ISOLATE_FAILED', message: String((e && e.message) || e) } }),
        { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }
  },
};
`;
