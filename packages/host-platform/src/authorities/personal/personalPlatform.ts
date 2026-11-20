import { IdentityError } from '@mosetta/identity';
import { SqlRootSourcePolicies } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { OriginSourcePolicies, RootSourcePolicies } from '../sourcePolicy';
import type { IOriginSourceRule, IRootSourceDeployment } from '../sourcePolicy';
import type { IPersonalHostRuntime } from './personalHost';

export interface IPersonalPlatformConfig {
  readonly compiled: IRootSourceDeployment | undefined;
  readonly originRules?: readonly IOriginSourceRule[] | undefined;
  database(): ISqlDatabase | null;
}

/** Fresh event-local runtime. All database operations re-open this invocation's primary binding. */
export function personalPlatformRuntimeOf(config: IPersonalPlatformConfig): IPersonalHostRuntime | null {
  const originRules = config.originRules;
  const compiled = config.compiled;
  if (!originRules?.length && !compiled) return null;
  const database = (): ISqlDatabase => {
    const db = config.database(); if (!db) throw new IdentityError('IDENTITY_UNAVAILABLE'); return db;
  };
  return {
    database,
    policies: () => (originRules?.length
      ? new OriginSourcePolicies(database, originRules)
      : new RootSourcePolicies(() => new SqlRootSourcePolicies(database()), compiled!)),
  };
}
