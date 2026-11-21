import { IdentityError } from '@mosetta/identity';
import type { ISiteIconAsk, ISiteIconResult, ISiteIconPort } from '@mosetta/content/siteIconMutations';
import { rootResourceRuntime } from '../resourceRuntime';
import type { IRootResourceRuntimeConfig } from '../resourceRuntime';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { contentStoreBinding } from '../content/contentStore';
import { ContentMutationReconciler, contentReconcilerStoreOpener } from '../content/contentReconciler';
import { RootSiteIconExecutor, SITE_ICON_KIND, SITE_ICON_LOOKUP } from './siteIconExecutor';
import type { IRootSiteIconBrief } from './siteIconExecutor';
import { RootSiteIconController } from './siteIconController';

export interface IRootSiteIconRuntime extends IRootResourceRuntimeConfig {
  readonly fetch?: typeof fetch;
  readonly sourcePolicy?: IRootSourcePolicyPort | null;
  readonly draw?: (brief: IRootSiteIconBrief, transport: typeof fetch) => Promise<string | null>;
}

async function siteIconPort(projectId: string, originalPass: string, config: IRootSiteIconRuntime,
  slot: 'content' | 'platform', admission?: IRootSourceAdmission): Promise<ISiteIconPort> {
  const bound = admission ? JSON.parse(JSON.stringify(admission)) as IRootSourceAdmission : undefined;
  const sourcePolicy = bound ? async () => {
    if (bound.slot !== slot || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
    await config.sourcePolicy.check(bound); return { slot: bound.slot, ...bound.seal };
  } : undefined;
  const state = await rootResourceRuntime(config, projectId, originalPass, { sourcePolicy, metadataPermission: ({ ownership }) => {
    if (ownership.kind !== SITE_ICON_KIND || ownership.lookupKey !== SITE_ICON_LOOKUP || ownership.scopeId !== 'common') throw new IdentityError('FORBIDDEN');
    return { permission: 'content.edit', scopeId: 'common' };
  } });
  // Ordinary icon changes never participate in a held creation bootstrap.
  if (state.source.project.ready !== true) throw new IdentityError('FORBIDDEN');
  const send = config.fetch ?? fetch.bind(globalThis);
  const reconciler = new ContentMutationReconciler({
    database: config.database,
    openStore: contentReconcilerStoreOpener(config.database, config.providers, send),
  });
  return new RootSiteIconExecutor({ database: config.database, authority: state.authority,
    binding: contentStoreBinding(state.source, config.providers, send),
    fetch: send, name: state.source.project.subdomain,
    reconcileStale: async () => (await reconciler.reconcile({ projectId })).reconciled,
    ...(config.draw ? { draw: config.draw } : {}) });
}

/** HTTP uses the actual selected bearer; native editor callbacks additionally require content Source33. */
export function rootSiteIconController(projectId: string, config: IRootSiteIconRuntime, source?: IRootSourceAdmission): RootSiteIconController {
  return new RootSiteIconController(projectId, (target, pass) => siteIconPort(target, pass, config, 'content', source));
}

/** The Root PlatformControl broker calls this with its own checked native admission and original pass. */
export async function rootPlatformSiteIcon(projectId: string, originalPass: string, ask: ISiteIconAsk, config: IRootSiteIconRuntime,
  source: IRootSourceAdmission): Promise<ISiteIconResult> {
  if (!source || source.slot !== 'platform') throw new IdentityError('FORBIDDEN');
  return (await siteIconPort(projectId, originalPass, config, 'platform', source)).set(ask);
}
