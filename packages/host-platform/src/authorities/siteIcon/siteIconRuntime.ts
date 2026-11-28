import { IdentityError } from '@mosetta/identity';
import type { ISiteIconAsk, ISiteIconPort, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import { rootResourceRuntime } from '../resourceRuntime';
import type { IRootResourceRuntimeConfig } from '../resourceRuntime';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { contentStoreBinding } from '../content/contentStore';
import { RootSiteIconExecutor, SITE_ICON_KIND, SITE_ICON_LOOKUP } from './siteIconExecutor';
import type { IRootSiteIconBrief } from './siteIconExecutor';
import { RootSiteIconController } from './siteIconController';

export interface IRootSiteIconRuntime extends IRootResourceRuntimeConfig {
  readonly fetch?: typeof fetch;
  readonly sourcePolicy?: IRootSourcePolicyPort | null;
  readonly draw?: (brief: IRootSiteIconBrief, transport: typeof fetch) => Promise<string | null>;
}

interface ISiteIconPortOptions {
  readonly projectId: string;
  readonly originalPass: string;
  readonly config: IRootSiteIconRuntime;
  readonly slot: 'content' | 'platform';
  readonly admission?: IRootSourceAdmission;
}

async function siteIconPort(options: ISiteIconPortOptions): Promise<ISiteIconPort> {
  const { projectId, originalPass, config, slot, admission } = options;
  const bound = admission ? JSON.parse(JSON.stringify(admission)) as IRootSourceAdmission : undefined;
  const sourcePolicy = bound ? async () => {
    if (bound.slot !== slot || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
    await config.sourcePolicy.check(bound);
    return { slot: bound.slot, ...bound.seal };
  } : undefined;
  const state = await rootResourceRuntime(config, projectId, originalPass, {
    sourcePolicy,
    metadataPermission: ({ ownership }) => {
      if (ownership.kind !== SITE_ICON_KIND || ownership.lookupKey !== SITE_ICON_LOOKUP || ownership.scopeId !== 'common') {
        throw new IdentityError('FORBIDDEN');
      }
      return { permission: 'content.edit', scopeId: 'common' };
    },
  });
  if (state.source.project.ready !== true) throw new IdentityError('FORBIDDEN');
  const send = config.fetch ?? fetch.bind(globalThis);
  return new RootSiteIconExecutor({
    database: config.database,
    authority: state.authority,
    binding: contentStoreBinding(state.source, config.providers, send),
    fetch: send,
    name: state.source.project.subdomain,
    ...(config.draw ? { draw: config.draw } : {}),
  });
}

/** HTTP uses the actual selected bearer; native editor callbacks additionally require content Source33. */
export function rootSiteIconController(projectId: string, config: IRootSiteIconRuntime, source?: IRootSourceAdmission): RootSiteIconController {
  return new RootSiteIconController(projectId, (target, pass) => siteIconPort({ projectId: target, originalPass: pass, config, slot: 'content', admission: source }));
}

/** The Root PlatformControl broker calls this with its own checked native admission and original pass. */
export async function rootPlatformSiteIcon(
  ...args: [projectId: string, originalPass: string, ask: ISiteIconAsk, config: IRootSiteIconRuntime, source: IRootSourceAdmission]
): Promise<ISiteIconResult> {
  const [projectId, originalPass, ask, config, source] = args;
  if (!source || source.slot !== 'platform') throw new IdentityError('FORBIDDEN');
  return (await siteIconPort({ projectId, originalPass, config, slot: 'platform', admission: source })).set(ask);
}
