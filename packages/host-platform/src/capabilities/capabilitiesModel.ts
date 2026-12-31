// Unified site-resource capabilities model and `token.scope ∩ RBAC(person)` authorization formula.
import { AccessPolicy } from '@mosetta/server-action/access';
import type { IProjectAllowance } from '@mosetta/server-action/access';
import type { TActionCapability } from '@mosetta/server-action/core';

export const CAPABILITIES_API_PREFIX = '/__mosetta__/capabilities';

/** Site resource capabilities shared across RPC bindings, Capabilities HTTP API, CLI, MCP, and services. */
export type TSiteResourceCapability
  = | 'content.read' | 'content.write' | 'media.read' | 'media.write' | 'previews.share'
    | 'code.read' | 'code.manage' | 'repositories.read' | 'database.read' | 'database.write'
    | 'actions.invoke' | 'admin.api';

export const SITE_RESOURCE_CAPABILITIES: readonly TSiteResourceCapability[] = [
  'content.read',
  'content.write',
  'media.read',
  'media.write',
  'previews.share',
  'code.read',
  'code.manage',
  'repositories.read',
  'database.read',
  'database.write',
  'actions.invoke',
  'admin.api',
] as const;

/** Safe read-only capabilities granted by default when downscoping a session (e.g. `mosetta dev --site`). */
export const READ_ONLY_SITE_CAPABILITIES: readonly TSiteResourceCapability[] = [
  'content.read',
  'media.read',
  'code.read',
  'repositories.read',
  'database.read',
  'actions.invoke',
] as const;

const SITE_RESOURCE_CAPABILITY_SET = new Set<string>(SITE_RESOURCE_CAPABILITIES);
const READ_ONLY_CAPABILITY_SET = new Set<string>(READ_ONLY_SITE_CAPABILITIES);

/** Compatibility map from legacy service door tokens to unified capabilities. */
export const LEGACY_SERVICE_DOOR_CAPABILITIES: Readonly<Record<string, readonly TSiteResourceCapability[]>> = Object.freeze({
  '@media': ['media.read', 'media.write'],
  '@code': ['code.read', 'code.manage'],
  '@previews': ['previews.share'],
  '@repositories': ['repositories.read'],
});

/** Type guard for site resource capabilities. */
export function isSiteResourceCapability(value: unknown): value is TSiteResourceCapability {
  return typeof value === 'string' && SITE_RESOURCE_CAPABILITY_SET.has(value);
}

/** Expands legacy service door entries (`@media`, `@code`, `@previews`, `@repositories`) into unified capabilities. */
export function expandLegacyGrantEntries(entries: readonly string[]): Set<TSiteResourceCapability> {
  const out = new Set<TSiteResourceCapability>();
  for (const entry of entries) {
    if (isSiteResourceCapability(entry)) {
      out.add(entry);
      continue;
    }
    const mapped = LEGACY_SERVICE_DOOR_CAPABILITIES[entry];
    if (mapped) {
      for (const cap of mapped) out.add(cap);
    }
  }
  return out;
}

function canAnywhere(
  policy: AccessPolicy,
  subject: { readonly may: readonly IProjectAllowance[] },
  target: { readonly scopeIds: readonly string[]; readonly permission: string },
): boolean {
  if (policy.can(subject, target.permission, '*')) return true;
  return target.scopeIds.some((scope) => policy.can(subject, target.permission, scope));
}

const RBAC_CAPABILITY_RULES: readonly {
  readonly cap: TSiteResourceCapability;
  readonly anyScope?: readonly string[];
  readonly project?: readonly string[];
  readonly always?: true;
  readonly owner?: true;
}[] = [
  { cap: 'content.read', anyScope: ['content.read'] },
  { cap: 'content.write', anyScope: ['content.edit'] },
  { cap: 'media.read', anyScope: ['content.read', 'media.read'] },
  { cap: 'media.write', anyScope: ['content.edit', 'media.write'] },
  { cap: 'previews.share', anyScope: ['content.read', 'content.edit'] },
  { cap: 'code.read', anyScope: ['content.read'], project: ['code.edit', 'code.release'] },
  { cap: 'code.manage', project: ['code.edit', 'code.release'] },
  { cap: 'repositories.read', anyScope: ['content.edit'], project: ['code.edit'] },
  { cap: 'database.read', anyScope: ['content.read'], project: ['code.edit', 'database.read'] },
  { cap: 'database.write', anyScope: ['content.edit'], project: ['code.edit', 'database.write'] },
  { cap: 'actions.invoke', always: true },
  { cap: 'admin.api', owner: true, project: ['palettes.manage', 'secrets.manage'] },
];

function addResourceGrants(
  granted: Set<TSiteResourceCapability>,
  checks: {
    readonly has: (perm: string) => boolean;
    readonly hasProject: (perm: string) => boolean;
    readonly isOwner: boolean;
  },
): void {
  for (const rule of RBAC_CAPABILITY_RULES) {
    const allowed = Boolean(
      rule.always
      || (rule.owner && checks.isOwner)
      || rule.anyScope?.some((perm) => checks.has(perm))
      || rule.project?.some((perm) => checks.hasProject(perm)),
    );
    if (allowed) granted.add(rule.cap);
  }
}

/** Computes which site resource capabilities a person's RBAC allowances permit on a project. */
export function rbacCapabilitiesFor(options: {
  readonly projectId: string;
  readonly scopeIds: readonly string[];
  readonly may: readonly IProjectAllowance[];
}): Set<TSiteResourceCapability> {
  const granted = new Set<TSiteResourceCapability>();
  if (!options.may.length) return granted;
  const policy = new AccessPolicy(options.projectId, options.scopeIds);
  const subject = { may: options.may };
  const scopeIds = options.scopeIds.length ? options.scopeIds : ['common'];
  addResourceGrants(granted, {
    has: (permission) => canAnywhere(policy, subject, { scopeIds, permission }),
    hasProject: (permission) => policy.can(subject, permission, '*'),
    isOwner: options.may.some((a) => a.permission === '*' && a.scopeId === '*'),
  });
  return granted;
}

export interface IEffectiveCapabilitiesInput {
  readonly projectId: string;
  readonly scopeIds: readonly string[];
  readonly may: readonly IProjectAllowance[];
  readonly tokenScopes?: readonly string[] | null;
  readonly readOnly?: boolean;
}

/** Evaluates the unified access formula: `Capabilities(token / client) ∩ RBAC(person)`. */
export function resolveEffectiveCapabilities(input: IEffectiveCapabilitiesInput): Set<TSiteResourceCapability> {
  const rbac = rbacCapabilitiesFor(input);
  const narrowed = new Set<TSiteResourceCapability>();
  const tokenCapSet = input.tokenScopes ? expandLegacyGrantEntries(input.tokenScopes) : null;
  for (const cap of rbac) {
    if (tokenCapSet && !tokenCapSet.has(cap)) continue;
    if (input.readOnly && !READ_ONLY_CAPABILITY_SET.has(cap)) continue;
    narrowed.add(cap);
  }
  return narrowed;
}

const READ_ONLY_VIA_SUFFIX = ':read-only';
const DEFAULT_READ_ONLY_VIA = 'capabilities:read-only';
const MAX_DOWNSCOPE_VIA_LENGTH = 64;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Normalizes a client-supplied downscope `via` label so the delegated token always carries the `:read-only` marker. */
export function normalizeReadOnlyVia(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_READ_ONLY_VIA;
  const trimmed = value.trim();
  if (!trimmed || hasControlChar(trimmed)) return DEFAULT_READ_ONLY_VIA;
  const maxPrefixLength = MAX_DOWNSCOPE_VIA_LENGTH - READ_ONLY_VIA_SUFFIX.length;
  const withoutSuffix = trimmed.endsWith(READ_ONLY_VIA_SUFFIX)
    ? trimmed.slice(0, -READ_ONLY_VIA_SUFFIX.length).trim()
    : trimmed;
  const prefix = withoutSuffix.slice(0, maxPrefixLength).trim();
  return prefix ? `${prefix}${READ_ONLY_VIA_SUFFIX}` : DEFAULT_READ_ONLY_VIA;
}

/** True when a delegation `via` chain marks the caller token as read-only. */
export function isReadOnlyViaChain(via: readonly string[] | undefined): boolean {
  return via?.some((entry) => entry === DEFAULT_READ_ONLY_VIA || entry.endsWith(READ_ONLY_VIA_SUFFIX)) ?? false;
}

/** Returns the read-only RBAC permissions to request during `IdentityDelegation` downscope (`*.read`). */
export function readOnlyDelegationPermissions(): readonly string[] {
  return ['content.read'];
}

/** Computes the effective capabilities a read-only downscoped token actually receives for a project. */
export function resolveDownscopedReadOnlyCapabilities(
  projectId: string,
  callerCapabilities: ReadonlySet<TSiteResourceCapability>,
): readonly TSiteResourceCapability[] {
  const delegatedMay: readonly IProjectAllowance[] = readOnlyDelegationPermissions().map((permission) => ({
    projectId,
    permission,
    scopeId: '*',
  }));
  const delegated = resolveEffectiveCapabilities({
    projectId,
    scopeIds: ['common'],
    may: delegatedMay,
    readOnly: true,
  });
  return READ_ONLY_SITE_CAPABILITIES.filter((cap) => delegated.has(cap) && callerCapabilities.has(cap));
}

/** Parses optional comma/space-separated capability scopes header (`x-mosetta-capabilities`). */
export function parseRequestedCapabilitiesHeader(headerValue: string | null): readonly TSiteResourceCapability[] | null {
  if (!headerValue?.trim()) return null;
  const parts = headerValue.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const valid = parts.filter(isSiteResourceCapability);
  return valid.length ? [...new Set(valid)] : [];
}

/** Standardized 403 JSON response when a required site capability is missing from `token.scope ∩ RBAC`. */
export function capabilityDeniedResponse(
  capability: TActionCapability,
  options?: { readonly code?: string; readonly message?: string },
): Response {
  const code = options?.code ?? 'CAPABILITY_DENIED';
  const message = options?.message ?? `Missing required capability "${capability}"`;
  return new Response(JSON.stringify({ error: { code, capability, message } }), {
    status: 403,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}
