import { defineServerSide, DiInject, DiServerAction, ServerAction, SITE_TOKEN, REQUEST_TOKEN } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { ServerActionToken } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { SiteIconClient } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';

@DiServerAction(new ServerActionToken<ISiteIconAsk, object>({ actionName: 'setIcon', serverModuleName: 'icon' }))
class SetIcon extends ServerAction<ISiteIconAsk, object> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall, @DiInject(REQUEST_TOKEN) private readonly request: Request) {
    super();
  }

  authorize({ caller }: IServerActionAccess<ISiteIconAsk>) {
    return caller !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ svg: builder.string().optional(), remove: builder.boolean().optional() }).strict();
  }

  async action({ input }: IServerActionPayload<ISiteIconAsk>) {
    const result = await new SiteIconClient(this.site).set(input);
    return { result, authorization: this.request.headers.get('authorization'), cookie: this.request.headers.get('cookie') };
  }
}
export default defineServerSide({ services: [SetIcon] });
