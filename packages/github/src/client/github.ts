// THE PLATFORM'S GITHUB APP: how a person's repository becomes readable to the assistant moving
// their site in. The person installs the app on the repositories they choose; GitHub sends them back
// to the cabinet with the installation and a code, which is changed for the person's own token —
// only to ask GitHub which installations are theirs to use (an installation id in an address proves
// nothing). Reading a repository later takes an installation token, minted from the app's key for
// that one installation, read-only, for an hour.

const API = 'https://api.github.com';
const HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'mosetta' };
const FILE_MAX = 200_000;
const TREE_MAX = 2_000;

// a path of the cabinet — never `//host`, which a browser reads as another site
const RETURN_RE = /^\/(?![/\\])[A-Za-z0-9/_?=&.%-]{0,300}$/;

/** where the app is installed, or the repositories it reads are chosen */
export const installPage = (slug: string): string => `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

/** GitHub's page that asks the person to let the app know them, coming back to `callback` with a code */
export const authorizePage = (clientId: string, callback: string, state: string): string => `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callback)}&state=${encodeURIComponent(state)}`;

/** where the person goes back to: a page of the cabinet, or of a project's site — anywhere else, the interview */
export function backOf(asked: string | null | undefined, projectsDomain: string | null | undefined): string {
  if (!asked) return '/start';
  if (RETURN_RE.test(asked)) return asked;
  if (!projectsDomain) return '/start';
  try {
    const url = new URL(asked);
    const site = url.hostname.toLowerCase().endsWith(`.${projectsDomain.toLowerCase()}`) ? url.hostname.slice(0, -(projectsDomain.length + 1)) : '';
    return url.protocol === 'https:' && /^[a-z0-9-]+$/.test(site) && !url.username && !url.password && !url.port && RETURN_RE.test(`${url.pathname}${url.search}`)
      ? `${url.origin}${url.pathname}${url.search}`
      : '/start';
  } catch {
    return '/start';
  }
}

export interface IGithubApp {
  readonly appId: string;
  /** the app's private key, PKCS#8 PEM */
  readonly privateKey: string;
}

export class GithubError extends Error {}

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const text64 = (text: string): string => base64url(new TextEncoder().encode(text));

/** the app's own word, for ten minutes: a JWT signed with its key (RS256) */
export async function appJwt(app: IGithubApp, now: Date = new Date()): Promise<string> {
  const pem = app.privateKey.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  let der: Uint8Array<ArrayBuffer>;
  try {
    der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  } catch {
    throw new GithubError('the GitHub app\'s key is no PEM');
  }
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const at = Math.floor(now.getTime() / 1000);
  const unsigned = `${text64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${text64(JSON.stringify({ iat: at - 60, exp: at + 9 * 60, iss: app.appId }))}`;
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${base64url(signature)}`;
}

async function asked<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    const said = (await res.text().catch(() => '')).slice(0, 200);
    throw new GithubError(`GitHub refused ${what}: ${res.status}${said ? ` ${said}` : ''}`);
  }
  return res.json() as Promise<T>;
}

/**
 * A read-only token for one installation, for an hour — narrowed to one of its repositories when
 * named (`owner/repo`): a repository linked to a project is read by any of its editors, and that
 * must open nothing else the installation holds.
 */
export async function installationToken(app: IGithubApp, installationId: number, fetchImpl: typeof fetch = fetch, repository?: string): Promise<string> {
  const name = repository?.split('/')[1];
  const res = await fetchImpl(`${API}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: { ...HEADERS, authorization: `Bearer ${await appJwt(app)}` },
    body: JSON.stringify({ ...(name ? { repositories: [name] } : {}), permissions: { contents: 'read', metadata: 'read' } }),
  });
  return (await asked<{ token: string }>(res, 'a token for the installation')).token;
}

/** the person's own token for the code GitHub sent back with them */
export async function userToken(clientId: string, clientSecret: string, code: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'mosetta' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
  });
  const body = await asked<{ access_token?: string; error_description?: string }>(res, 'the sign-in code');
  if (!body.access_token) throw new GithubError(`GitHub refused the sign-in code: ${body.error_description ?? 'no token'}`);
  return body.access_token;
}

/** the installations of the app the person may use, with the accounts they are on */
export async function userInstallations(token: string, fetchImpl: typeof fetch = fetch): Promise<{ id: number; account: string }[]> {
  const res = await fetchImpl(`${API}/user/installations?per_page=100`, { headers: { ...HEADERS, authorization: `Bearer ${token}` } });
  const body = await asked<{ installations?: { id: number; account?: { login?: string } }[] }>(res, 'the installations');
  return (body.installations ?? []).map((i) => ({ id: i.id, account: i.account?.login ?? '' }));
}

export interface IRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly description: string | null;
}

/** the repositories an installation lets the app read */
export async function installationRepositories(app: IGithubApp, installationId: number, fetchImpl: typeof fetch = fetch): Promise<IRepository[]> {
  const token = await installationToken(app, installationId, fetchImpl);
  const res = await fetchImpl(`${API}/installation/repositories?per_page=100`, { headers: { ...HEADERS, authorization: `Bearer ${token}` } });
  const body = await asked<{ repositories?: { full_name: string; private: boolean; default_branch: string; description: string | null }[] }>(res, 'the repositories');
  return (body.repositories ?? []).map((r) => ({ fullName: r.full_name, installationId, private: r.private, defaultBranch: r.default_branch, description: r.description }));
}

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** a repository's files, by path — what is worth reading of it first: no dependencies, no builds */
export async function repositoryTree(token: string, fullName: string, fetchImpl: typeof fetch = fetch): Promise<{ paths: string[]; truncated: boolean }> {
  if (!REPO_RE.test(fullName)) throw new GithubError('not a repository name');
  const repo = await asked<{ default_branch: string }>(await fetchImpl(`${API}/repos/${fullName}`, { headers: { ...HEADERS, authorization: `Bearer ${token}` } }), 'the repository');
  const tree = await asked<{ tree?: { path: string; type: string }[]; truncated?: boolean }>(
    await fetchImpl(`${API}/repos/${fullName}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`, { headers: { ...HEADERS, authorization: `Bearer ${token}` } }),
    'the repository\'s files',
  );
  const paths = (tree.tree ?? []).filter((e) => e.type === 'blob' && !/(^|\/)(node_modules|\.next|dist|build|out|coverage|\.git)\//.test(e.path)).map((e) => e.path);
  return { paths: paths.slice(0, TREE_MAX), truncated: Boolean(tree.truncated) || paths.length > TREE_MAX };
}

/** one file of a repository, as text */
export async function repositoryFile(token: string, fullName: string, path: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!REPO_RE.test(fullName)) throw new GithubError('not a repository name');
  const res = await fetchImpl(`${API}/repos/${fullName}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
    headers: { ...HEADERS, accept: 'application/vnd.github.raw', authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new GithubError(`GitHub refused ${path}: ${res.status}`);
  const text = await res.text();
  return text.length > FILE_MAX ? `${text.slice(0, FILE_MAX)}\n… (${text.length - FILE_MAX} more characters cut)` : text;
}
