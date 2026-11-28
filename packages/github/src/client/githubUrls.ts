import { GithubError } from '../errors';

export interface IGithubAuthorizeOptions {
  readonly clientId: string;
  readonly callback: string;
  readonly state: string;
}

const GITHUB_API_ORIGIN = 'https://api.github.com';

/** A cabinet-local path — rejects protocol-relative `//host` or backslash tricks. */
const RETURN_RE = /^\/(?![/\\])[A-Za-z0-9/_?=&.%-]{0,300}$/;

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const NEXT_LINK_RE = /<([^>]+)>;\s*rel="next"/i;

/** Builds GitHub OAuth/App URLs and validates return paths, repo names, and pagination links. */
export class GithubUrlParser {
  static readonly RETURN_RE = RETURN_RE;

  static readonly REPO_RE = REPO_RE;

  /** URL where the GitHub App is installed or its repositories are chosen. */
  static installPage(slug: string): string {
    return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
  }

  /** GitHub OAuth authorize URL returning to `callback` with `state`. */
  static authorizePage(options: IGithubAuthorizeOptions): string {
    return `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(options.clientId)}&redirect_uri=${encodeURIComponent(options.callback)}&state=${encodeURIComponent(options.state)}`;
  }

  /**
   * Validates a post-OAuth return target: allows a cabinet-relative path or an HTTPS URL
   * on a single-label subdomain of `projectsDomain`; anything else falls back to `/start`.
   */
  static safeReturnPath(
    asked: string | null | undefined,
    projectsDomain: string | null | undefined,
  ): string {
    if (!asked) return '/start';
    if (RETURN_RE.test(asked)) return asked;
    if (!projectsDomain) return '/start';
    try {
      const url = new URL(asked);
      const suffix = `.${projectsDomain.toLowerCase()}`;
      const hostname = url.hostname.toLowerCase();
      const site = hostname.endsWith(suffix) ? url.hostname.slice(0, -(projectsDomain.length + 1)) : '';
      const validOrigin = url.protocol === 'https:'
        && /^[a-z0-9-]+$/.test(site)
        && !url.username
        && !url.password
        && !url.port;
      return validOrigin && RETURN_RE.test(`${url.pathname}${url.search}`)
        ? `${url.origin}${url.pathname}${url.search}`
        : '/start';
    } catch {
      // fallback: malformed return URL safely defaults to /start
      return '/start';
    }
  }

  /** Validates an `owner/name` repository identifier or throws `GithubError`. */
  static assertRepositoryName(fullName: string): string {
    if (!REPO_RE.test(fullName)) {
      throw GithubError.invalidRepository(fullName);
    }
    return fullName;
  }

  /** Parses an RFC 5988 `Link` header and returns the `rel="next"` URL if it targets `api.github.com`. */
  static nextPageUrl(linkHeader: string | null): string | null {
    if (!linkHeader) return null;
    const match = NEXT_LINK_RE.exec(linkHeader);
    if (!match) return null;
    try {
      const url = new URL(match[1]);
      return url.origin === GITHUB_API_ORIGIN ? url.toString() : null;
    } catch {
      // fallback: malformed pagination link header stops pagination safely
      return null;
    }
  }
}

/** @deprecated Use `GithubUrlParser.installPage` instead. */
export function installPage(slug: string): string {
  return GithubUrlParser.installPage(slug);
}

/** @deprecated Use `GithubUrlParser.authorizePage({ clientId, callback, state })` instead. */
export function authorizePage(clientId: string, callback: string, state: string): string {
  return GithubUrlParser.authorizePage({ clientId, callback, state });
}

/** @deprecated Use `GithubUrlParser.safeReturnPath` instead. */
export function backOf(
  asked: string | null | undefined,
  projectsDomain: string | null | undefined,
): string {
  return GithubUrlParser.safeReturnPath(asked, projectsDomain);
}
