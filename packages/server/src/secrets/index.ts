// A HOST'S SECRETS (ADR-0083): what a site's server modules ask for by name (SECRETS_TOKEN of
// @mosetta/server-action), kept by the host of the installation — not by a platform, and not by
// Cloudflare: sealed under the host's root key (from wherever the host keeps it), stored in its SQL
// or in an object store, resolved for a module by the narrowest scope that names it.
export { aesGcmSealer, SealingKeyError, sealPlace } from './sealing';
export type { ISealer } from './sealing';
export { HOST_HELD_SCOPE, MemorySecrets, ProjectSecrets, scopesOfModule, SECRET_VALUE_MAX, secretNameIssue, secretScopeIssue } from './projectSecrets';
export type { IProjectSecretsOptions, ISecretEntry, ISecretInput, ISecretsStore, ISecretView, TSecretSetResult } from './projectSecrets';
export { SECRETS_TABLE_SQL, SqlSecrets } from './sqlSecrets';
export type { ISqlDatabase, ISqlStatement } from './sqlSecrets';
export { StoreSecrets } from './storeSecrets';
export type { ISecretsObjects } from './storeSecrets';

/** where a host keeps its root key: a key service's binding (Cloudflare Secrets Store), or a secret of its own */
export interface ISecretsKeyEnv {
  /** a binding that hands the key out when asked — Cloudflare Secrets Store */
  readonly SECRETS_KEK?: { get(): Promise<string> };
  /** the key itself (32 random bytes, base64), as a secret of the host's own — an installation of its own */
  readonly SECRETS_KEY?: string;
}

/**
 * How the host's root key is had — null: the host keeps none, and keeps no secrets. Never a key made
 * up or read from anywhere else: a host that quietly sealed real secrets under a default would be
 * worse than one that keeps none.
 */
export function secretsKeyOf(env: ISecretsKeyEnv): (() => Promise<string>) | null {
  const kek = env.SECRETS_KEK;
  if (kek && typeof kek.get === 'function') return () => kek.get();
  const own = typeof env.SECRETS_KEY === 'string' ? env.SECRETS_KEY.trim() : '';
  return own ? () => Promise.resolve(own) : null;
}
