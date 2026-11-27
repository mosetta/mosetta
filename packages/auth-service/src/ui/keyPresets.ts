import { PROGRAM_KEY_TTL_PRESETS, STATIC_PROGRAM_MAX_TTL_SECONDS } from '@mosetta/identity';
import type { TProgramKeyExpiry } from '@mosetta/identity';

export type TProgramKeyPresetId = 'ci-palette' | 'ai-agent' | 'content-publisher';

export interface IProgramKeyPreset {
  readonly id: TProgramKeyPresetId;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly defaultExpiry: TProgramKeyExpiry;
  readonly labelPrefix: string;
}

export const PROGRAM_KEY_PRESETS: readonly IProgramKeyPreset[] = [
  {
    id: 'ci-palette',
    name: 'CI/CD Palette',
    description: 'Push draft previews and release palette builds from GitHub Actions or GitLab CI.',
    permissions: ['code.edit', 'code.release'],
    defaultExpiry: 'never',
    labelPrefix: 'CI/CD',
  },
  {
    id: 'ai-agent',
    name: 'AI Agent',
    description: 'Read site content, edit page/prefab drafts and media, and push draft palettes — without publishing or deleting.',
    permissions: ['content.read', 'content.edit', 'code.edit'],
    defaultExpiry: '90d',
    labelPrefix: 'AI Agent',
  },
  {
    id: 'content-publisher',
    name: 'Content Publisher',
    description: 'Read, edit, and publish site pages and prefabs.',
    permissions: ['content.read', 'content.edit', 'content.publish'],
    defaultExpiry: '90d',
    labelPrefix: 'Content',
  },
];

export const PROGRAM_KEY_EXPIRY_OPTIONS: readonly { readonly value: TProgramKeyExpiry; readonly label: string }[] = [
  { value: 'never', label: 'No expiration (until revoked)' },
  { value: '1y', label: '1 year' },
  { value: '90d', label: '90 days' },
  { value: '30d', label: '30 days' },
  { value: 'oauth', label: 'OAuth bundle (10-min access + rotating refresh, 30 days)' },
];

const PRESET_MAP = new Map<string, IProgramKeyPreset>(PROGRAM_KEY_PRESETS.map((preset) => [preset.id, preset]));
const EXPIRY_SET = new Set<string>(PROGRAM_KEY_EXPIRY_OPTIONS.map((opt) => opt.value));
const PROJECT_HINT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

export function programKeyPresetOf(value: string | null | undefined): IProgramKeyPreset | null {
  if (!value) return null;
  return PRESET_MAP.get(value.trim().toLowerCase()) ?? null;
}

export function programKeyExpiryOf(value: string | null | undefined): TProgramKeyExpiry | null {
  if (!value) return null;
  const cleaned = value.trim().toLowerCase();
  return EXPIRY_SET.has(cleaned) ? cleaned as TProgramKeyExpiry : null;
}

export function programProjectHintOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim();
  return PROJECT_HINT_RE.test(cleaned) ? cleaned : null;
}

export function defaultLabelForPreset(preset: IProgramKeyPreset | null, project: string | null): string {
  if (preset && project) return `${preset.labelPrefix} (${project})`;
  if (preset) return preset.name;
  if (project) return `Key (${project})`;
  return '';
}

export function programApproveOptionsFor(expiry: TProgramKeyExpiry | null): { readonly staticPass: true; readonly programTtlSeconds: number } | undefined {
  if (!expiry || expiry === 'oauth') return undefined;
  return { staticPass: true, programTtlSeconds: PROGRAM_KEY_TTL_PRESETS[expiry] };
}

/** Sessions lasting 50+ years represent "No expiration (until revoked)". */
export function isNoExpirationSession(createdAt: number, expiresAt: number): boolean {
  return expiresAt - createdAt >= Math.floor(STATIC_PROGRAM_MAX_TTL_SECONDS / 2);
}
