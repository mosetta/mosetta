import { Errors } from '@mosetta/core';
import { GithubError } from '../errors';
import { GithubAppAuth } from './githubAuth';
import type { IGithubApp } from './githubAuth';
import type {
  IGithubClientOptions,
  IGithubInstallation,
  IInstallationTokenOptions,
  IRepository,
  IRepositoryFileOptions,
  IRepositoryTree,
  IUserTokenOptions,
  TInstallationTokenArgs,
  TRepositoryFileArgs,
  TUserTokenArgs,
} from './githubTypes';
import { GithubUrlParser } from './githubUrls';

const API_BASE = 'https://api.github.com';
const OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEFAULT_HEADERS: Readonly<Record<string, string>> = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'mosetta',
};
const FILE_MAX = 200_000;
const TREE_MAX = 2_000;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_RETRY_DELAY_MS = 200;
const IGNORED_TREE_PATH_RE = /(^|\/)(node_modules|\.next|dist|build|out|coverage|\.git)\//;

interface IPaginatedRequest<TPage, TItem> {
  readonly initialUrl: string;
  readonly token: string;
  readonly what: string;
  readonly extract: (page: TPage) => readonly TItem[];
}

interface IRawInstallationPage {
  readonly installations?: readonly { readonly id: number; readonly account?: { readonly login?: string } }[];
}

interface IRawRepositoryPage {
  readonly repositories?: readonly {
    readonly full_name: string;
    readonly private: boolean;
    readonly default_branch: string;
    readonly description: string | null;
  }[];
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Read-only GitHub App & OAuth REST client with pagination and optional transient-error retries. */
export class GithubClient {
  private readonly fetchImpl: typeof fetch;

  private readonly maxRetries: number;

  private readonly retryDelayMs: number;

  private readonly maxPages: number;

  private readonly now: () => Date;

  constructor(options: IGithubClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = Math.max(0, options.maxRetries ?? 0);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
    this.now = options.now ?? (() => new Date());
  }

  /** Mints a read-only installation token, optionally narrowed to a single `owner/repo`. */
  async createInstallationToken(options: IInstallationTokenOptions): Promise<string> {
    const repoName = options.repository?.split('/')[1];
    const jwt = await GithubAppAuth.signAppJwt(options.app, this.now());
    const body = await this.requestJson<{ readonly token: string }>(
      `${API_BASE}/app/installations/${options.installationId}/access_tokens`,
      {
        method: 'POST',
        headers: this.apiHeaders(jwt),
        body: JSON.stringify({
          ...(repoName ? { repositories: [repoName] } : {}),
          permissions: { contents: 'read', metadata: 'read' },
        }),
      },
      'a token for the installation',
    );
    return body.token;
  }

  /** Exchanges an OAuth sign-in code for the user's access token. */
  async exchangeUserToken(options: IUserTokenOptions): Promise<string> {
    const body = await this.requestJson<{ readonly access_token?: string; readonly error_description?: string }>(
      OAUTH_TOKEN_URL,
      {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'mosetta' },
        body: JSON.stringify({
          client_id: options.clientId,
          client_secret: options.clientSecret,
          code: options.code,
        }),
      },
      'the sign-in code',
    );
    if (!body.access_token) {
      throw GithubError.oauthRefused(body.error_description ?? 'no token');
    }
    return body.access_token;
  }

  /** Lists the installations accessible to the user's token across paginated responses. */
  listUserInstallations(token: string): Promise<IGithubInstallation[]> {
    return this.fetchPaginated<IRawInstallationPage, IGithubInstallation>({
      initialUrl: `${API_BASE}/user/installations?per_page=100`,
      token,
      what: 'the installations',
      extract: (page) => (page.installations ?? []).map((item) => ({
        id: item.id,
        account: item.account?.login ?? '',
      })),
    });
  }

  /** Lists the repositories an installation grants the app access to across paginated responses. */
  async listInstallationRepositories(app: IGithubApp, installationId: number): Promise<IRepository[]> {
    const token = await this.createInstallationToken({ app, installationId });
    return this.fetchPaginated<IRawRepositoryPage, IRepository>({
      initialUrl: `${API_BASE}/installation/repositories?per_page=100`,
      token,
      what: 'the repositories',
      extract: (page) => (page.repositories ?? []).map((repo) => ({
        fullName: repo.full_name,
        installationId,
        private: repo.private,
        defaultBranch: repo.default_branch,
        description: repo.description,
      })),
    });
  }

  /** Lists a repository's source blob paths, excluding dependency and build directories. */
  async getRepositoryTree(token: string, fullName: string): Promise<IRepositoryTree> {
    GithubUrlParser.assertRepositoryName(fullName);
    const headers = this.apiHeaders(token);
    const repo = await this.requestJson<{ readonly default_branch: string }>(
      `${API_BASE}/repos/${fullName}`,
      { headers },
      'the repository',
    );
    const tree = await this.requestJson<{
      readonly tree?: readonly { readonly path: string; readonly type: string }[];
      readonly truncated?: boolean;
    }>(
      `${API_BASE}/repos/${fullName}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`,
      { headers },
      'the repository\'s files',
    );
    const paths = (tree.tree ?? [])
      .filter((entry) => entry.type === 'blob' && !IGNORED_TREE_PATH_RE.test(entry.path))
      .map((entry) => entry.path);
    return {
      paths: paths.slice(0, TREE_MAX),
      truncated: Boolean(tree.truncated) || paths.length > TREE_MAX,
    };
  }

  /** Reads a single file from a repository as raw text, truncating very large files. */
  async getRepositoryFile(options: IRepositoryFileOptions): Promise<string> {
    GithubUrlParser.assertRepositoryName(options.fullName);
    const encodedPath = options.path.split('/').map(encodeURIComponent).join('/');
    const res = await this.requestWithRetry(
      `${API_BASE}/repos/${options.fullName}/contents/${encodedPath}`,
      { headers: this.apiHeaders(options.token, 'application/vnd.github.raw') },
      options.path,
    );
    if (!res.ok) {
      await res.body?.cancel();
      throw GithubError.apiRefused(options.path, res.status);
    }
    const text = await res.text();
    return text.length > FILE_MAX
      ? `${text.slice(0, FILE_MAX)}\n… (${text.length - FILE_MAX} more characters cut)`
      : text;
  }

  private apiHeaders(token: string, accept?: string): Record<string, string> {
    return {
      ...DEFAULT_HEADERS,
      ...(accept ? { accept } : {}),
      authorization: `Bearer ${token}`,
    };
  }

  private async fetchPaginated<TPage, TItem>(request: IPaginatedRequest<TPage, TItem>): Promise<TItem[]> {
    const items: TItem[] = [];
    let nextUrl: string | null = request.initialUrl;
    for (let page = 0; nextUrl !== null && page < this.maxPages; page++) {
      const res = await this.requestWithRetry(nextUrl, { headers: this.apiHeaders(request.token) }, request.what);
      const body = await this.parseJsonResponse<TPage>(res, request.what);
      items.push(...request.extract(body));
      nextUrl = GithubUrlParser.nextPageUrl(res.headers.get('link'));
    }
    return items;
  }

  private async requestJson<T>(url: string, init: RequestInit, what: string): Promise<T> {
    const res = await this.requestWithRetry(url, init, what);
    return this.parseJsonResponse<T>(res, what);
  }

  private async parseJsonResponse<T>(res: Response, what: string): Promise<T> {
    if (!res.ok) {
      const snippet = (await res.text().catch(() => '')).slice(0, 200);
      throw GithubError.apiRefused(what, res.status, snippet);
    }
    return res.json() as Promise<T>;
  }

  private async requestWithRetry(url: string, init: RequestInit, what: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.fetchImpl(url, init);
        if (res.ok || !isRetryableStatus(res.status) || attempt >= this.maxRetries) {
          return res;
        }
        await res.body?.cancel();
      } catch (caught) {
        const error = Errors.toError(caught);
        if (attempt >= this.maxRetries) {
          throw GithubError.networkFailed(what, error);
        }
      }
      await delayMs(this.retryDelayMs * (2 ** attempt));
    }
  }
}

/** @deprecated Use `new GithubClient({ fetchImpl }).createInstallationToken({ app, installationId, repository })` instead. */
export function installationToken(...args: TInstallationTokenArgs): Promise<string> {
  const [app, installationId, fetchImpl = fetch, repository] = args;
  return new GithubClient({ fetchImpl }).createInstallationToken({ app, installationId, repository });
}

/** @deprecated Use `new GithubClient({ fetchImpl }).exchangeUserToken({ clientId, clientSecret, code })` instead. */
export function userToken(...args: TUserTokenArgs): Promise<string> {
  const [clientId, clientSecret, code, fetchImpl = fetch] = args;
  return new GithubClient({ fetchImpl }).exchangeUserToken({ clientId, clientSecret, code });
}

/** @deprecated Use `new GithubClient({ fetchImpl }).listUserInstallations(token)` instead. */
export function userInstallations(token: string, fetchImpl: typeof fetch = fetch): Promise<IGithubInstallation[]> {
  return new GithubClient({ fetchImpl }).listUserInstallations(token);
}

/** @deprecated Use `new GithubClient({ fetchImpl }).listInstallationRepositories(app, installationId)` instead. */
export function installationRepositories(
  app: IGithubApp,
  installationId: number,
  fetchImpl: typeof fetch = fetch,
): Promise<IRepository[]> {
  return new GithubClient({ fetchImpl }).listInstallationRepositories(app, installationId);
}

/** @deprecated Use `new GithubClient({ fetchImpl }).getRepositoryTree(token, fullName)` instead. */
export function repositoryTree(
  token: string,
  fullName: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IRepositoryTree> {
  return new GithubClient({ fetchImpl }).getRepositoryTree(token, fullName);
}

/** @deprecated Use `new GithubClient({ fetchImpl }).getRepositoryFile({ token, fullName, path })` instead. */
export function repositoryFile(...args: TRepositoryFileArgs): Promise<string> {
  const [token, fullName, path, fetchImpl = fetch] = args;
  return new GithubClient({ fetchImpl }).getRepositoryFile({ token, fullName, path });
}
