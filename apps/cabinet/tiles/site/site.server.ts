// A SITE'S ICON (ADR-0082) as the cabinet project's own code sets it: the person's site, read from
// the registry (this project's database); the icon kept in the site's own content with the platform's
// store template (siteIconStore.ts), and drawn by a model with the key — both from this project's
// secrets. A module of its own: the model's SDK rides only here, never in the account every page of
// the cabinet reads.
//
// Secrets (scope /cabinet): PLATFORM_PROVIDERS — the store template; ANTHROPIC_API_KEY (or
// OPENROUTER_API_KEY for a model named with a slash); setting ICON_MODEL (default claude-sonnet-5-5).
import { ProjectAccess } from '@mosetta/server-action/access';
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  REQUEST_TOKEN,
  SECRETS_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, ISecrets, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IPerson } from '@mosetta/tenancy';
import { hostOf } from '@mosetta/cloudflare/provisioning';
import { provisioningOf } from '../projects/platformProvisioning';
import { siteIconOver } from './siteIconStore';
import { CABINET_OPERATE, carryIconsToken, siteIconToken } from './siteCommon';
import { carryIcons, setSiteIcon } from './siteIconLogic';
import type { ICarriedIcons, IIconAsk, TSiteIcon } from './siteCommon';

/** the model that draws an icon unless the setting names another */
const ICON_MODEL = 'claude-sonnet-5-5';

const personOf = (caller: ICaller | null): IPerson | null => (typeof caller?.id === 'string' && caller.id.length > 0 && typeof caller.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0
  ? { id: caller.id, via: caller.via, login: caller.login }
  : null);

@DiServerAction(siteIconToken, { description: 'Sets the icon of a site of the signed-in person: a picture copied in from an address, a new one drawn by a model, or none' })
class SiteIconAction extends ServerAction<IIconAsk, TSiteIcon> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize({ caller }: IServerActionAccess<IIconAsk>) {
    return personOf(caller) !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      id: builder.string().min(1).max(64),
      url: builder.string().max(2048).optional(),
      draw: builder.boolean().optional(),
      remove: builder.boolean().optional(),
      about: builder.string().max(2000).optional(),
      colors: builder.array(builder.string().max(40)).max(8).optional(),
    });
  }

  async action({ input }: IServerActionPayload<IIconAsk>): Promise<TSiteIcon> {
    const person = personOf(this.caller);
    if (!person) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'nobody is signed in' };
    const held = await provisioningOf(this.db, this.secrets, this.request);
    return setSiteIcon({
      registry: new SqlRegistry(this.db),
      iconOf: async (project) => {
        if (!held) return null;
        const [anthropic, openrouter, named] = await Promise.all([this.secrets.get('ANTHROPIC_API_KEY'), this.secrets.get('OPENROUTER_API_KEY'), this.secrets.get('ICON_MODEL')]);
        const keys = { anthropic: anthropic?.trim() || null, openrouter: openrouter?.trim() || null };
        return siteIconOver(held.p.contentOf(project), `https://${hostOf(project, held.p)}`, keys.anthropic || keys.openrouter ? { keys, model: named?.trim() || ICON_MODEL } : null);
      },
    }, person, input);
  }
}

@DiServerAction(carryIconsToken, { description: 'One-off: the sites\' icons carried from the registry into each site\'s own content — again changes nothing' })
class CarryIconsAction extends ServerAction<{}, ICarriedIcons> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize({ caller, request }: IServerActionAccess<{}>) {
    // an operator's action: for whoever may operate the platform from its cabinet — its owners
    return (ProjectAccess.of(request)?.can(caller, CABINET_OPERATE, '*') ?? false);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<ICarriedIcons> {
    const held = await provisioningOf(this.db, this.secrets, this.request);
    if (!held) throw new Error('the project keeps no PLATFORM_PROVIDERS among its secrets');
    // the column the registry's model no longer reads: where the icons were kept
    const { results } = await this.db.prepare('SELECT id, icon FROM projects WHERE icon IS NOT NULL').all<{ id: string; icon: string }>();
    return carryIcons(results, (id) => new SqlRegistry(this.db).byId(id), (project) => siteIconOver(held.p.contentOf(project), `https://${hostOf(project, held.p)}`, null));
  }
}

export default defineServerSide({ services: [SiteIconAction, CarryIconsAction] });
