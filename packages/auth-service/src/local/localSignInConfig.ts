import { IdentityError } from '@mosetta/identity';
import type { IBrowserSessionStore } from '../browser/browserSessionStore';
import { normalizeIdentityOrigin } from '../http/runtime';
import type { IAuthRuntimeConfig, IIdentityRuntime } from '../http/runtime';
import type { TIdentitySignInConfig } from '../http/signIn';
import { LocalCredentials } from './localCredentials';
import type { TLocalPasswordDeriver } from './localCredentials';

interface ILocalAuthOptions {
  readonly sessions: IBrowserSessionStore;
  readonly cabinetOrigin?: string;
  readonly derive: TLocalPasswordDeriver;
}

/** Separate construction keeps the password endpoint unreachable when OIDC is configured. */
export function createLocalSignInConfig(
  config: IAuthRuntimeConfig,
  runtime: IIdentityRuntime,
  options: ILocalAuthOptions,
): TIdentitySignInConfig {
  if (!options.sessions || typeof options.derive !== 'function') throw new IdentityError('INVALID_CONFIG');
  return {
    origin: normalizeIdentityOrigin(config.policy.issuer),
    home: normalizeIdentityOrigin(options.cabinetOrigin ?? config.policy.issuer) + '/',
    local: new LocalCredentials(config.db, options.derive),
    runtime,
    sessions: options.sessions,
  };
}
