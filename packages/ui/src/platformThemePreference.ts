export { platformThemeStyles } from './styles/platformThemeStyles';

export type TPlatformTheme = 'dark' | 'light';

export const PLATFORM_THEME_COOKIE = 'mosetta_theme';

const PARENT_DOMAINS = ['mosetta.org', 'mosetta.dev', 'mosetta.link'] as const;
const COOKIE_MAX_AGE_SECONDS = 31536000;

export function parsePlatformTheme(value: unknown): TPlatformTheme | null {
  return value === 'dark' || value === 'light' ? value : null;
}

export function readPlatformThemeCookie(header: string): TPlatformTheme | null {
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0 || part.slice(0, eq).trim() !== PLATFORM_THEME_COOKIE) continue;
    const parsed = parsePlatformTheme(part.slice(eq + 1).trim());
    if (parsed) return parsed;
  }
  return null;
}

export function platformThemeCookieDomain(hostname: string): string | null {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, '');
  const root = PARENT_DOMAINS.find((one) => clean === one || clean.endsWith('.' + one));
  return root ? '.' + root : null;
}

export function platformThemeCookie(theme: TPlatformTheme, hostname: string, secure: boolean): string {
  const parts = [
    `${PLATFORM_THEME_COOKIE}=${theme}`,
    'Path=/',
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
    'SameSite=Lax',
  ];
  const domain = platformThemeCookieDomain(hostname);
  if (domain) parts.push(`Domain=${domain}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
