import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { ISiteIconPort } from '@mosetta/content/siteIconMutations';
import { RootSiteIconExecutor, SiteIconCommandError } from './siteIconExecutor';

/** Root door with the target fixed by actual host routing. No cookie, source header or body proof. */
export class RootSiteIconController {
  constructor(private readonly projectId: string, private readonly open: (projectId: string, originalPass: string) => Promise<ISiteIconPort>) {}

  async handle(request: Request): Promise<Response> {
    const headers = { 'cache-control': 'no-store' };
    try {
      if (request.method !== 'POST') return Response.json({ error: { code: 'METHOD' } }, { status: 405, headers });
      const url = new URL(request.url);
      if (url.search || url.hash) throw new IdentityError('INVALID_REQUEST');
      const matched = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '');
      if (!matched || matched[1].length > 16384) throw new IdentityError('INVALID_PASS');
      const input = RootSiteIconExecutor.ask(await IdentityBodies.json(request, 450000));
      return Response.json(await (await this.open(this.projectId, matched[1])).set(input), { headers });
    } catch (error) {
      // safe: command and identity errors are converted into bounded JSON error responses
      if (error instanceof SiteIconCommandError) return Response.json({ error: { code: error.code } }, { status: error.status, headers });
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return Response.json({ error: { code: failure.code } }, { status: failure.status, headers });
    }
  }
}
