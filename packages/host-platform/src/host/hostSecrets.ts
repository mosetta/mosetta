// Portable host secrets HTTP door and isolate secrets grant helper (zero Cloudflare imports).
import type { ProjectSecrets } from '@mosetta/server/secrets';
import type { TSecretsGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';

export const SECRETS_PATH = '/__mosetta__/secrets';

export interface ISecretsActorName {
  readonly via: string;
  readonly login: string;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

interface IParsedSecretBody {
  readonly scope: string;
  readonly name: string;
  readonly value: unknown;
  readonly secret: unknown;
}

async function parseSecretBody(request: Request): Promise<IParsedSecretBody | Response> {
  let body: { scope?: unknown; name?: unknown; value?: unknown; secret?: unknown };
  try {
    body = await request.json() as typeof body;
  } catch {
    // fallback: malformed JSON payload maps to 400 BAD_REQUEST
    return json(400, { error: { code: 'BAD_REQUEST', message: 'a JSON body with "scope" and "name" (and "value", "secret" to set one)' } });
  }
  const { scope, name, value, secret } = body ?? {};
  if (typeof scope !== 'string' || typeof name !== 'string') {
    return json(400, { error: { code: 'BAD_REQUEST', message: '"scope" and "name" are strings' } });
  }
  return { scope, name, value, secret };
}

/** the endpoint — for a signed-in editor; `owner`: whether they own the project (only an owner manages its secrets) */
export async function handleHostSecrets(
  ...args: [
    request: Request,
    person: ISecretsActorName,
    secrets: ProjectSecrets | null | undefined,
    projectId: string | null | undefined,
    owner: boolean,
  ]
): Promise<Response> {
  const [request, person, secrets, projectId, owner] = args;
  if (!secrets || !projectId) return json(501, { error: { code: 'NO_SECRETS', message: 'this host keeps no secrets: it has no root key (SECRETS_KEK or SECRETS_KEY)' } });
  if (!owner) return json(403, { error: { code: 'OWNER_ONLY', message: 'only an owner of the project manages its secrets' } });
  const listed = async () => json(200, { secrets: await secrets.list(projectId) });
  if (request.method === 'GET') return listed();
  if (request.method !== 'PUT' && request.method !== 'DELETE') return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET, PUT or DELETE' } });
  const parsed = await parseSecretBody(request);
  if (parsed instanceof Response) return parsed;
  if (request.method === 'DELETE') {
    return await secrets.remove(projectId, parsed.scope, parsed.name)
      ? listed()
      : json(404, { error: { code: 'NO_SUCH_SECRET', message: `no ${parsed.name} in ${parsed.scope}` } });
  }
  if (typeof parsed.value !== 'string' || typeof parsed.secret !== 'boolean') {
    return json(400, { error: { code: 'BAD_REQUEST', message: '"value" is a string, "secret" a boolean — true: never shown again' } });
  }
  const set = await secrets.set(
    projectId,
    { scope: parsed.scope, name: parsed.name, value: parsed.value, secret: parsed.secret },
    `${person.via}:${person.login}`,
  );
  return set.ok ? listed() : json(400, { error: { code: set.code, message: set.message } });
}

/** whose secrets a stub opens: the project and the module it was granted to (props stay on the host's side) */
export interface ISecretsGrantProps {
  readonly project: string;
  readonly namespace: string;
  readonly module: string;
}

/**
 * The runner's secrets grant for one project: a stub per server module through `ctx.exports` (the
 * capability offered as `SecretsCapability` — the host's, or the platform's). None where the runtime
 * does not offer it (node, tests, a host that keeps no secrets).
 */
export function secretsThrough(ctx: IHostContext | undefined, projectId: string | null | undefined): TSecretsGrant | undefined {
  const entrypoint = ctx?.exports?.SecretsCapability as ((options: { props: ISecretsGrantProps }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return ({ namespace, name }) => entrypoint({ props: { project: projectId, namespace, module: name } });
}
