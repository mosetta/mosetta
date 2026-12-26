// Local dev secrets reader backed by `<appRoot>/.mosetta/secrets.json` (read per call).
// Pure JS/Node factory — no Cloudflare WorkerEntrypoint.
import { Errors } from '@mosetta/core';
import type { TSecretsGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { createDiskFetcher } from './diskFetcher';
import type { IFetcher } from './diskFetcher';
import { DevSecretsError } from './errors';
import { readDotEnvLocal } from './twin/twinSecrets';

export interface IDevSecretsEnv {
  /** Read-only fetcher over the project's `.mosetta/` directory. */
  readonly DEV_SECRETS?: IFetcher;
}

export interface IDevSecretsProps {
  readonly namespace: string;
  readonly module: string;
}

export interface IDevSecretsCapability {
  get(name: string): Promise<string | null>;
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The value of the narrowest scope naming `name` for a module, out of the file's object; null — none. */
export function devSecretOf(
  ...[file, namespace, module, name]: [file: unknown, namespace: string, module: string, name: string]
): string | null {
  if (!file || typeof file !== 'object') return null;
  if (namespace === '@host' || namespace.startsWith('@host/')) return null;
  const scopes = namespace && module
    ? [`/${namespace}/${module}`, `/${namespace}`, '/']
    : namespace
      ? [`/${namespace}`, '/']
      : ['/'];
  for (const scope of scopes) {
    const values = (file as Record<string, unknown>)[scope];
    const value = values && typeof values === 'object' ? (values as Record<string, unknown>)[name] : undefined;
    if (typeof value === 'string') return value;
  }
  return null;
}

/**
 * Plain in-process secrets capability reading `secrets.json` from `secretsSource` (a directory path
 * or `IFetcher`) on every `get()` call so edits take effect immediately without restart.
 */
export function createDevSecrets(
  secretsSource: string | IFetcher | undefined,
  props: IDevSecretsProps = { namespace: '', module: '' },
  appRoot?: string,
): IDevSecretsCapability {
  const folder = typeof secretsSource === 'string'
    ? createDiskFetcher(secretsSource, { writable: false })
    : secretsSource;

  const fallbackEnvLocal = (name: string): string | null => {
    if (!appRoot || props.namespace === '@host' || props.namespace.startsWith('@host/')) return null;
    const values = readDotEnvLocal(appRoot);
    return Object.hasOwn(values, name) ? values[name] : null;
  };

  return {
    async get(name: string): Promise<string | null> {
      if (!NAME_RE.test(name)) {
        throw new DevSecretsError('INVALID_SECRET_NAME', `${name} is not a name a secret may have — UPPER_SNAKE_CASE`);
      }
      if (!folder) return fallbackEnvLocal(name);
      const res = await folder.fetch('http://secrets/secrets.json');
      if (res.status === 404) return fallbackEnvLocal(name);
      if (!res.ok) {
        throw new DevSecretsError('SECRETS_READ_FAILED', `.mosetta/secrets.json cannot be read (${res.status})`);
      }
      let file: unknown;
      try {
        file = JSON.parse(await res.text());
      } catch (e) {
        const cause = Errors.toError(e);
        throw new DevSecretsError('SECRETS_INVALID_JSON', `.mosetta/secrets.json is not JSON (${cause.message})`, cause);
      }
      return devSecretOf(file, props.namespace, props.module, name) ?? fallbackEnvLocal(name);
    },
  };
}

/** Factory compatible with `IHostContext['exports']['DevSecrets']`. */
export function createDevSecretsFactory(
  secretsSource: string | IFetcher | undefined,
  appRoot?: string,
): (options: { readonly props: IDevSecretsProps }) => IDevSecretsCapability {
  const folder = typeof secretsSource === 'string'
    ? createDiskFetcher(secretsSource, { writable: false })
    : secretsSource;
  return ({ props }) => createDevSecrets(folder, props, appRoot);
}

/** The runner's secrets grant on dev: a capability per server module through `ctx.exports`. */
export function devSecretsThrough(ctx: IHostContext | undefined): TSecretsGrant | undefined {
  const entrypoint = ctx?.exports?.DevSecrets as ((options: { props: IDevSecretsProps }) => unknown) | undefined;
  return typeof entrypoint === 'function'
    ? ({ namespace, name }) => entrypoint({ props: { namespace, module: name } })
    : undefined;
}
