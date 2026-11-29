// the runtime module's types come from a local shim (no @cloudflare/workers-types in the repo)
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./cloudflareWorkers.d.ts" />
// DEV SECRETS: `mosetta dev` gives a project's server modules the values of `.mosetta/secrets.json`
// (outside git, plain text — there is nothing to seal on the developer's machine), by the scopes the
// platform uses — the narrowest one naming a value wins:
//
//   { "/": { "MAIL_FROM": "hello@acme.test" }, "/acme/booking": { "D1_TOKEN": "…" } }
//
// The file is read on every ask: an edit is seen at once, without a restart. The dev host re-exports
// `DevSecrets` and hands `devSecretsThrough(ctx)` to the runner, as the platform does its own.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Errors } from '@mosetta/core';
import type { TSecretsGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { WorkerdSecretError } from './errors';

interface IFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface IDevSecretsEnv {
  /** disk service: the project's `.mosetta/` folder, read-only */
  readonly DEV_SECRETS?: IFetcher;
}

export interface IDevSecretsProps {
  readonly namespace: string;
  readonly module: string;
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** the value of the narrowest scope naming `name` for a module, out of the file's object; null — none */
export function devSecretOf(
  ...[file, namespace, module, name]: [file: unknown, namespace: string, module: string, name: string]
): string | null {
  if (!file || typeof file !== 'object') return null;
  for (const scope of [`/${namespace}/${module}`, `/${namespace}`, '/']) {
    const values = (file as Record<string, unknown>)[scope];
    const value = values && typeof values === 'object' ? (values as Record<string, unknown>)[name] : undefined;
    if (typeof value === 'string') return value;
  }
  return null;
}

export class DevSecrets extends WorkerEntrypoint<IDevSecretsEnv, IDevSecretsProps> {
  async get(name: string): Promise<string | null> {
    if (!NAME_RE.test(name)) {
      throw new WorkerdSecretError({
        appErrorType: 'INVALID_SECRET_NAME',
        message: `${name} is not a name a secret may have — UPPER_SNAKE_CASE`,
        status: 400,
        exposure: 'public',
      });
    }
    const folder = this.env.DEV_SECRETS;
    if (!folder) return null;
    const res = await folder.fetch('http://secrets/secrets.json');
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new WorkerdSecretError({
        appErrorType: 'SECRETS_UNREADABLE',
        message: `.mosetta/secrets.json cannot be read (${res.status})`,
        status: 503,
      });
    }
    let file: unknown;
    try {
      file = JSON.parse(await res.text());
    } catch (caught) {
      const cause = Errors.toError(caught);
      throw new WorkerdSecretError({
        appErrorType: 'SECRETS_INVALID_JSON',
        message: `.mosetta/secrets.json is not JSON (${cause.message})`,
        status: 500,
        parentError: cause,
      });
    }
    return devSecretOf(file, this.ctx.props.namespace, this.ctx.props.module, name);
  }
}

/** the runner's secrets grant on dev: a stub per server module through `ctx.exports` */
export function devSecretsThrough(ctx: IHostContext | undefined): TSecretsGrant | undefined {
  const entrypoint = ctx?.exports?.DevSecrets as ((options: { props: IDevSecretsProps }) => unknown) | undefined;
  return typeof entrypoint === 'function' ? ({ namespace, name }) => entrypoint({ props: { namespace, module: name } }) : undefined;
}
