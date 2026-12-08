import { defineServerSide, DiInject, DiServerAction, PLATFORM_TOKEN, PlatformControlError, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IPlatformOperations, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { siteIconToken } from './siteCommon';
import type { IIconAsk, TSiteIcon } from './siteCommon';
import { SiteIconService } from './siteIconLogic';
import { SiteIconPort } from './siteIconStore';
import type { ISiteIconPlatform } from './siteIconStore';

/** @action-case cabinet.site.icon [auth,validation,happy,error] — Update or remove a site icon via Root authority */
@DiServerAction(siteIconToken, { description: 'Sets a project icon through its private Root authority' })
class SiteIconAction extends ServerAction<IIconAsk, TSiteIcon> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize({ caller }: IServerActionAccess<IIconAsk>) {
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().min(1).max(512), svg: builder.string().max(40000).optional(),
      picture: builder.object({ type: builder.string().max(100), base64: builder.string().max(400000) }).optional(),
      url: builder.string().max(2048).optional(), draw: builder.boolean().optional(), remove: builder.boolean().optional(),
      about: builder.string().max(2000).optional(), colors: builder.array(builder.string().max(40)).max(8).optional() });
  }

  action({ input }: IServerActionPayload<IIconAsk>): Promise<TSiteIcon> {
    const port: (IPlatformOperations & Partial<ISiteIconPlatform>) | null = this.platform;
    if (!port || typeof port.siteIcon !== 'function') throw new PlatformControlError('PLATFORM_UNAVAILABLE');
    return new SiteIconService(new SiteIconPort({ siteIcon: (ask) => port.siteIcon(ask) })).update(input);
  }
}
export default defineServerSide({ services: [SiteIconAction] });
