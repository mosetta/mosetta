// A SITE'S ICON (ADR-0082) as the cabinet project's own code sets it: the person's site, read from
// the registry (this project's database); the picture kept in the site's media with the platform's
// store template, and drawn by a model with the key — both from this project's secrets. The words
// are the ones the platform's Worker speaks (@mosetta/cloudflare/icons). A module of its own: the
// model's SDK rides only here, never in the account every page of the cabinet reads.
//
// Secrets (scope /cabinet): PLATFORM_PROVIDERS — the store template; ANTHROPIC_API_KEY (or
// OPENROUTER_API_KEY for a model named with a slash); setting ICON_MODEL (default claude-sonnet-5-5).
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  SECRETS_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, ISecrets, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IUserRef } from '@mosetta/tenancy';
import { providersFor } from '@mosetta/cloudflare/provisioning';
import { iconFrom, projectIconWith } from '@mosetta/cloudflare/icons';
import { siteIconToken } from './siteCommon';
import { setSiteIcon } from './siteIconLogic';
import type { IIconAsk, TSiteIcon } from './siteCommon';

/** the model that draws an icon unless the setting names another */
const ICON_MODEL = 'claude-sonnet-5-5';

const personOf = (caller: ICaller | null): IUserRef | null => (typeof caller?.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0 ? { via: caller.via, login: caller.login } : null);

@DiServerAction(siteIconToken, { description: 'Sets the icon of a site of the signed-in person: a picture copied in from an address, a new one drawn by a model, or none' })
class SiteIconAction extends ServerAction<IIconAsk, TSiteIcon> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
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
    const registry = new SqlRegistry(this.db);
    return setSiteIcon({
      registry,
      iconOf: async (project) => {
        const [raw, anthropic, openrouter, named] = await Promise.all([
          this.secrets.get('PLATFORM_PROVIDERS'), this.secrets.get('ANTHROPIC_API_KEY'), this.secrets.get('OPENROUTER_API_KEY'), this.secrets.get('ICON_MODEL'),
        ]);
        if (!raw) return null;
        const keys = { anthropic: anthropic?.trim() || null, openrouter: openrouter?.trim() || null };
        const model = named?.trim() || ICON_MODEL;
        const icon = projectIconWith(registry, project, providersFor(JSON.parse(raw) as unknown[], project), keys.anthropic || keys.openrouter ? { keys, model } : null);
        return { set: icon.set, draw: icon.draw, from: (url) => iconFrom(icon, { url }) };
      },
    }, person, input);
  }
}

export default defineServerSide({ services: [SiteIconAction] });
