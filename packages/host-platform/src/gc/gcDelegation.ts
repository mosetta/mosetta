import { IdentityError } from '@mosetta/identity';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import type { IRootCodeIoConfig } from '../authorities/codeIoRuntime';
import type { IGcListing } from './gcListings';
import { summarizeGcPlans } from './gcPlanner';
import type { IGcProjectPlan, IGcRunResult } from './gcTypes';

export type TLoadContent = (projectIds: string[], nowMs: number) => Promise<IGcRunResult>;

/** The publishing API alone owns the two writable code credentials. A shared
 * platform read mount is never a fallback for an absent project target. */
export function ownerCodeStores(config: Pick<IRootCodeIoConfig, 'target'>, project: IProjectRecord): IStoreConnector[] {
  if (!project.ready || project.status !== 'active') return [];
  const pair = config.target(project, 'palettes/' + project.subdomain);
  const prefix = 'projects/' + project.subdomain + '/';
  if (!pair || pair.public.store !== 'public-code' || pair.private.store !== 'private-code') throw new IdentityError('INVALID_CONFIG');
  for (const provider of [pair.public, pair.private]) {
    const conn = provider.connector;
    if (provider.intent !== 'read-write' || conn.transport !== 's3' || conn.prefix !== prefix) throw new IdentityError('INVALID_CONFIG');
  }
  return [pair.public, pair.private];
}

export async function collectContent(listings: IGcListing[], load: TLoadContent, nowMs: number): Promise<{
  readonly plans: Map<string, IGcProjectPlan>;
  readonly summary: IGcRunResult['summary'];
}> {
  const ids = listings.filter((item) => item.publicCodeObjects.length || item.privateCodeObjects.length)
    .map((item) => item.state.project.id);
  const result = await load(ids, nowMs);
  const plans = new Map(result.projects.map((plan) => [plan.projectId, plan]));
  if (plans.size !== listings.length) throw new IdentityError('IDENTITY_UNAVAILABLE');
  for (const { state } of listings) {
    const plan = plans.get(state.project.id);
    if (!plan || plan.subdomain !== state.project.subdomain || !Array.isArray(plan.keptPaletteReleases)
      || plan.objectDeletes.some((item) => item.store !== 'media' && item.store !== 'content')) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
  return { plans, summary: result.summary };
}

/** The content half carries the SQL sweeps and the set of references it marked. */
export function combineGcPlans(code: IGcProjectPlan, content: IGcProjectPlan): IGcProjectPlan {
  const totals = summarizeGcPlans([code, content], { deletedObjects: 0, deletedBytes: 0, deletedSqlRows: 0 });
  return {
    ...code,
    protectedByGraceWindow: totals.protectedByGraceWindow,
    deletedMedia: content.deletedMedia,
    expiredContentDrafts: content.expiredContentDrafts,
    expiredMediaTickets: content.expiredMediaTickets,
    expiredMediaLeases: content.expiredMediaLeases,
    objectDeletes: [...code.objectDeletes, ...content.objectDeletes],
    totalDeleteObjects: totals.totalDeleteObjects,
    totalDeleteBytes: totals.totalDeleteBytes,
    totalDeleteSqlRows: totals.totalDeleteSqlRows,
    byCategory: totals.byCategory,
  };
}
