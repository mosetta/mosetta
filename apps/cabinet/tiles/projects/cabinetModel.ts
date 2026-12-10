export interface IProject {
  readonly id: string;
  readonly subdomain: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  readonly roles: readonly string[];
  readonly publicOrigin: string | null;
  readonly disabledDistributions?: readonly string[];
  readonly removable?: boolean;
  readonly namespace?: string;
  readonly secrets?: boolean;
  readonly icon?: string | null;
}

export interface IDistribution {
  readonly namespace: string;
  readonly title: string;
  readonly description?: string;
  readonly iconUrl?: string;
  readonly base: boolean;
}

export interface IAccount {
  readonly id: string;
  readonly login: string;
  readonly limit: number;
  readonly owned: number;
  readonly projectsDomain: string;
  readonly projects: readonly IProject[];
  readonly distributions?: readonly IDistribution[];
}

export type TLoad
  = | { state: 'loading' }
    | { state: 'signed-out' }
    | { state: 'failed'; message: string; traceId?: string }
    | { state: 'ready'; account: IAccount };

export const PROBLEMS: Record<string, string> = {
  INVALID_SUBDOMAIN: 'This address cannot be used',
  SUBDOMAIN_TAKEN: 'This address is taken',
  LIMIT_REACHED: 'You have created as many sites as you may',
  TEMPLATE_MISSING: 'New sites cannot be created right now',
  SEED_FAILED: 'The site was created but its pages were not written — create it again with the same address',
  CROSS_ORIGIN: 'The request was refused',
  SIGN_IN_REQUIRED: 'Sign in again',
  OWNER_ONLY: 'Only an owner of the site connects tile palettes',
  UNKNOWN_DISTRIBUTION: 'The platform has no such tile palette',
  BASE_DISTRIBUTION: 'The UI kit stays connected — the others are built on it',
  CONFIRMATION_MISMATCH: 'The name typed is not the site\'s',
  TEMPLATE_PROTECTED: 'New sites are copied from this one — it stays',
  DEDICATED_PROJECT: 'A dedicated site is retired by the platform',
  REMOVE_FAILED: 'The site could not be removed. Check its status and try again',
  NO_SUCH_TOKEN: 'This token is already gone',
  SIGN_IN_GONE: 'No sign-in waits under this code — it expired or was already used. Run mosetta login again',
};

export const STATUS_LABEL: Record<IProject['status'], string> = {
  provisioning: 'Being created',
  active: 'Live',
  suspended: 'Suspended',
  deleting: 'Removed',
};

export const PREVIEW_AUTH_ORIGIN = 'https://auth.mosetta.app';
export const PREVIEW_ACCOUNT_URL = 'https://auth.mosetta.app/account';

export const PREVIEW_ACCOUNT: IAccount = {
  id: 'preview-account',
  login: 'alex',
  limit: 5,
  owned: 2,
  projectsDomain: 'mosetta.app',
  projects: [
    {
      id: 'preview-site-1',
      subdomain: 'studio',
      host: 'studio.mosetta.app',
      status: 'active',
      mode: 'shared',
      roles: ['owner'],
      publicOrigin: 'https://studio.example.com',
      removable: true,
      secrets: true,
    },
    {
      id: 'preview-site-2',
      subdomain: 'journal',
      host: 'journal.mosetta.app',
      status: 'active',
      mode: 'shared',
      roles: ['owner'],
      publicOrigin: null,
      removable: true,
      secrets: true,
    },
  ],
};

/** Pure helpers for cabinet routes, problem copy, session-hint cookie, and domain rewrite rules. */
export class CabinetHelpers {
  static settingsPath(site: Pick<IProject, 'subdomain'>, tab?: string): string {
    return `/sites/${encodeURIComponent(site.subdomain)}${tab ? `/${tab}` : ''}`;
  }

  static problemMessage(code: string, message: string | undefined, fallback: string): string {
    return `${PROBLEMS[code] ?? fallback}${message && !PROBLEMS[code] ? ` — ${message}` : ''}`;
  }

  static setSignedInHint(login: string | null): void {
    try {
      const labels = window.location.hostname.split('.');
      const domain = labels.length > 2 && !/^\d+$/.test(labels[labels.length - 1])
        ? `; Domain=${labels.slice(1).join('.')}`
        : '';
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = login
        ? `mosetta_who=${encodeURIComponent(login)}; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax${domain}${secure}`
        : `mosetta_who=; Path=/; Max-Age=0; SameSite=Lax${domain}${secure}`;
    } catch {
      // safe: cookies may be blocked by the browser; the landing simply keeps showing "Sign in"
    }
  }

  static vercelRewrites(host: string): string {
    const origin = `https://${host}`;
    return JSON.stringify({
      trailingSlash: false,
      rewrites: [
        { source: '/blog', destination: `${origin}/blog` },
        { source: '/blog/:path*', destination: `${origin}/blog/:path*` },
        { source: '/:lang([a-z]{2})/blog', destination: `${origin}/:lang/blog` },
        { source: '/:lang([a-z]{2})/blog/:path*', destination: `${origin}/:lang/blog/:path*` },
        { source: '/blog-sitemap.xml', destination: `${origin}/sitemap.xml` },
      ],
    }, null, 2);
  }
}
