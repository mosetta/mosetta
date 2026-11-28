/**
 * Route prefix for GitHub App callback/setup/connect/add endpoints exposed by the platform
 * and redirected directly to the cabinet's own `/github/<step>` pages.
 */
export const GITHUB_PREFIX = '/__mosetta__/github';

export type TGithubRouteStep = 'connect' | 'add' | 'setup' | 'callback';

const STEPS: ReadonlySet<string> = new Set<TGithubRouteStep>(['connect', 'add', 'setup', 'callback']);

/** Redirects `/__mosetta__/github/<step>` requests to `/github/<step>` with query intact. */
export class GithubRouteHandler {
  constructor(private readonly prefix: string = GITHUB_PREFIX) {}

  handle(request: Request): Response {
    const url = new URL(request.url);
    const step = url.pathname.slice(this.prefix.length + 1);
    if (request.method !== 'GET') {
      return this.jsonResponse(405, { error: { code: 'METHOD' } });
    }
    if (!STEPS.has(step)) {
      return this.jsonResponse(404, {
        error: {
          code: 'NOT_HERE',
          message: 'the GitHub steps are the cabinet\'s own code now — its actions, and the page /github/<step>',
        },
      });
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: `/github/${step}${url.search}`,
        'cache-control': 'no-store',
      },
    });
  }

  private jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
}

/** @deprecated Use `new GithubRouteHandler().handle(request)` instead. */
export function handleGithub(request: Request): Response {
  return new GithubRouteHandler().handle(request);
}
