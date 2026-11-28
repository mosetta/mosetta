// CONNECTING AND DISCONNECTING the platform's tile palettes, from the workbench: the
// project's owner turns a palette off — its blocks leave every page of the site at once, the editor
// stops offering them — and on again. The project's editors see which are on; only an owner
// switches. The base palette (the one the others are built on) stays on.
//
//   GET /__mosetta__/distributions → {"distributions": [{namespace, title, base}], "disabled": [...], "owner": bool}
//   PUT /__mosetta__/distributions {"disabled": [...]} → the same, as it is now
import { Errors } from '@mosetta/core';
import type { IPlatformDistribution } from './provisioning';
import { distributionsIssue } from './provisioning';

export const DISTRIBUTIONS_PATH = '/__mosetta__/distributions';

/** the project's palettes, as its site switches them */
export interface IPalettesHere {
  /** the platform's palettes a project may switch */
  known(): Promise<readonly IPlatformDistribution[]>;
  /** the ones this project turned off, by namespace */
  readonly disabled: readonly string[];
  set(disabled: readonly string[]): Promise<boolean>;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/** the endpoint — for an editor of this project, signed in; `owner`: whether they own it */
export async function handlePalettesSwitch(request: Request, here: IPalettesHere | null | undefined, owner: boolean): Promise<Response> {
  if (!here) return json(501, { error: { code: 'NO_DISTRIBUTIONS', message: 'this site switches no tile palettes here' } });
  let known: readonly IPlatformDistribution[];
  try {
    known = await here.known();
  } catch (error) {
    return json(502, { error: { code: 'CATALOG', message: Errors.toError(error).message.slice(0, 200) } });
  }
  const answer = (disabled: readonly string[]): Response => json(200, {
    distributions: known.map((d) => ({ namespace: d.namespace, title: d.title, base: d.base })),
    disabled,
    owner,
  });
  if (request.method === 'GET') return answer(here.disabled);
  if (request.method !== 'PUT') return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or PUT' } });
  if (!owner) return json(403, { error: { code: 'OWNER_ONLY', message: 'only an owner of the project connects and disconnects tile palettes' } });
  let body: { disabled?: unknown };
  try {
    body = await request.json() as typeof body;
  } catch {
    // fallback: malformed JSON payload returns 400 BAD_REQUEST
    return json(400, { error: { code: 'BAD_REQUEST', message: 'a JSON body with "disabled" — the namespaces turned off' } });
  }
  const disabled = body?.disabled;
  if (!Array.isArray(disabled) || !disabled.every((n): n is string => typeof n === 'string')) {
    return json(400, { error: { code: 'BAD_REQUEST', message: '"disabled" is a list of tile palettes\' namespaces' } });
  }
  const issue = distributionsIssue(known, disabled);
  if (issue) return json(400, { error: issue });
  if (!await here.set(disabled)) return json(400, { error: { code: 'UNKNOWN_DISTRIBUTION', message: 'not tile palettes\' names' } });
  return answer(disabled);
}
