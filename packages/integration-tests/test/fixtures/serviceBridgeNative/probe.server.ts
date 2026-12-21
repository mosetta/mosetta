import { defineServerSide, DiInject, DiServerAction, REQUEST_TOKEN, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionPayload } from '@mosetta/server-action/server';
import { CALLER_TOKEN, HostContextCodec, ServerActionToken, SITE_HEADER } from '@mosetta/server-action/core';
import type { ICaller, ISiteOfCall } from '@mosetta/server-action/core';
import { ProjectAccess } from '@mosetta/server-action/access';

const token = new ServerActionToken<{ mode: string; marker: string }, unknown>({ serverModuleName: 'bridgeProbe', actionName: 'turn' });
const CONTENT = '@mosetta/editor@0.0.96/content/server';
let calls = 0;

@DiServerAction(token)
class Probe extends ServerAction<{ mode: string; marker: string }, unknown> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request) {
    super();
  }

  authorize() {
    return this.caller?.kind === 'delegated';
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ mode: builder.string(), marker: builder.string() });
  }

  async action({ input }: IServerActionPayload<{ mode: string; marker: string }>) {
    // Capture this invocation before another request enters the same warm isolate.
    const invocation = ++calls;
    const fetchContent = async (name: string) => {
      const response = await this.site.fetch(`/api/server-action/${CONTENT}/${name}`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosetta-identity': '{"id":"forged-callback-owner"}' },
        body: JSON.stringify({ marker: input.marker, projectId: 'forged-target', userId: 'forged-owner' }) });
      return { status: response.status, body: await response.json() };
    };
    const first = await fetchContent(input.mode === 'revoke' ? 'revokeConnection' : 'echo');
    const second = input.mode === 'revoke' ? await fetchContent('echo') : null;
    let code: unknown = null;
    if (input.mode !== 'revoke' && this.site.code) {
      const response = await this.site.code.fetch('/v1/palettes/shop/sources');
      code = { status: response.status, body: await response.json() };
    }
    const blocked: string[] = [];
    try {
      await this.site.fetch('https://foreign.test/api/server-action/');
    } catch {
      blocked.push('origin');
    }
    try {
      await this.site.fetch('/api/server-action/', { headers: { authorization: 'Bearer replacement' } });
    } catch {
      blocked.push('authorization');
    }
    try {
      await this.site.fetch('/api/server-action/', { headers: { cookie: 'owner-cookie' } });
    } catch {
      blocked.push('cookie');
    }
    return { calls: invocation, marker: input.marker, caller: this.caller, context: ProjectAccess.read(this.request), site: HostContextCodec.parseSite(this.request.headers.get(SITE_HEADER)),
      moduleAuthorization: this.request.headers.get('authorization'), moduleCookie: this.request.headers.get('cookie'),
      transferable: 'authorization' in this.site || 'key' in (this.site.code ?? {}), first, second, code, blocked };
  }
}

export default defineServerSide({ services: [Probe] });
