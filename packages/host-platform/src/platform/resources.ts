// A PERSON'S OWN REPOSITORIES, to link one to a site: what a site links from outside — the
// repository its code came from, the address of the site it moved away from — is kept by the
// editor's own memory module in the site's database; what stays the host's is what needs the
// platform's GitHub app: the person's own repositories, as GitHub said they are theirs. A service
// the site granted this door (`@repositories` — the assistant) asks it for the person whose call it
// serves, and reads a linked repository only when it is among them.
//
//   GET /__mosetta__/repositories?back=<this page> → {"connected", "repositories": [{fullName,
//       installationId, private}], "connect", "add"} — the person's own repositories; where GitHub is
//       connected, where one is added
import { Errors } from '@mosetta/core';
import type { IUserRef } from '@mosetta/tenancy';

export const REPOSITORIES_PATH = '/__mosetta__/repositories';

/** Minimal repository shape returned by a host's optional GitHub repository reach. */
export interface IReachRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly description: string | null;
}

/**
 * A person's own repositories, as the platform's GitHub app reads them — through the installations
 * GitHub said are theirs — and the cabinet's pages that connect GitHub or add a repository to the
 * app, each coming back to `back`.
 */
export interface IRepositoryReach {
  mine(person: IUserRef): Promise<IReachRepository[]>;
  connect(back: string): string;
  add(back: string): string;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/** the person's own repositories; where to connect GitHub and add one — for an editor of this project, signed in */
export async function handleRepositories(request: Request, person: IUserRef, reach: IRepositoryReach | null | undefined): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET' } });
  if (!reach) return json(501, { error: { code: 'NO_GITHUB', message: 'this platform has no GitHub app' } });
  const url = new URL(request.url);
  const asked = url.searchParams.get('back') ?? '';
  const back = asked.startsWith(`${url.origin}/`) ? asked : `${url.origin}/workbench`;
  let mine: IReachRepository[];
  try {
    mine = await reach.mine(person);
  } catch (error) {
    return json(502, { error: { code: 'GITHUB', message: Errors.toError(error).message.slice(0, 300) } });
  }
  return json(200, {
    connected: mine.length > 0,
    repositories: mine.map((r) => ({ fullName: r.fullName, installationId: r.installationId, private: r.private })),
    connect: reach.connect(back),
    add: reach.add(back),
  });
}
