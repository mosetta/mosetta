// GITHUB'S ADDRESSES of the platform's app in the cabinet — the ones registered at GitHub (its
// callback and setup URL) and the ones a workbench links to connect GitHub or add a repository. Each
// leads to the cabinet's own page that does the step: the person signed in there, the app's keys in
// the cabinet project's secrets. Nothing of it is decided here — the address and its query go on as
// they came.
//
//   GET /__mosetta__/github/connect?return=…           → 302 /github/connect?return=…
//   GET /__mosetta__/github/add?return=…               → 302 /github/add?return=…
//   GET /__mosetta__/github/setup?installation_id&setup_action[&state] → 302 /github/setup?…
//   GET /__mosetta__/github/callback?code&state[&…]    → 302 /github/callback?…

export const GITHUB_PREFIX = '/__mosetta__/github';

const STEPS = new Set(['connect', 'add', 'setup', 'callback']);

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export function handleGithub(request: Request): Response {
  const url = new URL(request.url);
  const step = url.pathname.slice(GITHUB_PREFIX.length + 1);
  if (request.method !== 'GET') return json(405, { error: { code: 'METHOD' } });
  if (!STEPS.has(step)) return json(404, { error: { code: 'NOT_HERE', message: 'the GitHub steps are the cabinet\'s own code now — its actions, and the page /github/<step>' } });
  return new Response(null, { status: 302, headers: { location: `/github/${step}${url.search}`, 'cache-control': 'no-store' } });
}
