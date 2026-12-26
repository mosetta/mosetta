import { isVariantId } from '@mosetta/content/manifest';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { EXPERIMENTS_ATTR, EXPERIMENTS_PREVIEW_ATTR } from '@mosetta/telemetry-core';
import type { TTelemetryAttrs } from '@mosetta/telemetry-core';
import type { IRenderEnv } from '../types';
import { disabledExtensionsOf } from '../ssr/extensions';
import { isRetiredActionVersion, RETIRED_VERSIONS_HEADER, retiredVersionsOf } from './actionVersionGate';
import { runSingleProvider, selectExtensionPointCandidates } from './extensionPointGate';
import type { IExtensionPointCandidate } from './extensionPointGate';
import { isHtmlOrDocument } from './cachePolicy';
import type { IGateDeps, ILineChosen, ISiteAsked } from './gateRouting';
import type { IFactoryTelemetry } from './gateTelemetry';
import { MAX_TTL_SEC } from './variantPassport';
import type { IVariantPassport, VariantPassportCodec } from './variantPassport';

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const POINT = 'mosetta.variant.selector';

export interface IVariantVisit {
  readonly env?: IRenderEnv;
  cookie?: string;
  /** The sorted `id=branch` word the gate vouched for on this visit. */
  variants?: string;
  /** A QA link (`?__exp=`) forced at least one branch of this visit. */
  preview?: boolean;
}

interface IVariantContext {
  readonly request: Request;
  readonly site: ISiteAsked;
  readonly line: ILineChosen;
  readonly visit: IVariantVisit;
  readonly codec: VariantPassportCodec;
  readonly invoke: (actionRequest: Request) => Promise<Response>;
}

function overrides(url: URL, ids: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const word of url.searchParams.getAll('__exp').flatMap((value) => value.split(','))) {
    const [key, branch, extra] = word.split('=');
    if (!branch || !BRANCH.test(branch) || extra !== undefined) continue;
    const matching = ids.filter((id) => id === key || id.endsWith(':' + key));
    if (matching.length === 1) result.set(matching[0], branch);
  }
  return result;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collect(data: unknown, ids: readonly string[], state: { passport: IVariantPassport; now: number }): void {
  if (!record(data) || !record(data.variants)) return;
  for (const id of ids) {
    const item = data.variants[id];
    if (item === undefined) {
      // A successful abstention uses the tile's default. Failures are retried.
      state.passport.entries[id] = ['', state.now + 30];
      continue;
    }
    if (!record(item)) continue;
    const { branch, ttlSec } = item;
    if (typeof branch !== 'string' || !BRANCH.test(branch)) continue;
    if (typeof ttlSec !== 'number' || !Number.isSafeInteger(ttlSec) || ttlSec < 1 || ttlSec > MAX_TTL_SEC) continue;
    state.passport.entries[id] = [branch, state.now + ttlSec];
  }
}

function contextOf(request: Request, authenticated: boolean) {
  const url = new URL(request.url);
  for (const name of ['__exp', '__mosetta_doc', 'previewToken', 'viewKey']) url.searchParams.delete(name);
  return {
    url: url.href,
    authenticated,
    country: request.headers.get('cf-ipcountry') ?? undefined,
    userAgent: request.headers.get('user-agent') ?? undefined,
    acceptLanguage: request.headers.get('accept-language') ?? undefined,
  };
}

async function resolveMissing(deps: IGateDeps, ctx: IVariantContext, state: {
  readonly passport: IVariantPassport; readonly now: number; readonly missing: readonly string[];
}): Promise<void> {
  const { site, line, request, invoke } = ctx;
  const snap = await deps.knowledge.tileDescriptorFor({
    manager: site.manager, registry: site.registry, selector: site.selector,
    epoch: site.epoch, override: site.override, neededVersions: new Map(),
  }).catch(() => null);
  if (!snap?.offers) return;
  const retired = retiredVersionsOf(request.headers);
  const candidates = selectExtensionPointCandidates({
    point: POINT, offers: snap.offers, privateTileHostOf: snap.privateTileHostOf,
    primaryHost: snap.sources?.[0]?.key, disabledDistributions: line.disabled,
    disabledExtensions: disabledExtensionsOf(request.headers),
  }).filter((candidate) => !isRetiredActionVersion(candidate.moduleId, retired));
  const owners = new Map<string, IExtensionPointCandidate | null>();
  for (const candidate of candidates) {
    owners.set(candidate.palette, owners.has(candidate.palette) ? null : candidate);
  }
  const { visitorId, subjectHash } = state.passport;
  const baseHeaders: Record<string, string> = {};
  const project = request.headers.get(PROJECT_ACCESS_HEADER);
  if (project) baseHeaders[PROJECT_ACCESS_HEADER] = project;
  const retiredHeader = request.headers.get(RETIRED_VERSIONS_HEADER);
  if (retiredHeader) baseHeaders[RETIRED_VERSIONS_HEADER] = retiredHeader;
  const baseRequest = new Request(request.url, { headers: baseHeaders });
  const requestContext = contextOf(request, subjectHash !== 'anon');
  async function resolveOwner([owner, candidate]: [string, IExtensionPointCandidate | null]): Promise<void> {
    const missingIds = state.missing.filter((id) => id.startsWith(owner + ':'));
    if (!candidate || !missingIds.length) return;
    const result = await runSingleProvider(candidate, {
      baseRequest, invoke, timeoutMs: 3000, maxBytes: 128 * 1024,
      input: { missingIds, visitorId, requestContext },
    });
    if (result?.ok) collect(result.data, missingIds, state);
  }
  await Promise.all([...owners].map(resolveOwner));
}

/** Resolve only route-owned ids. The sorted wire word is also the entire variant cache dimension. */
export async function withPageVariants(deps: IGateDeps, ctx: IVariantContext): Promise<ILineChosen> {
  const { line, request, visit, codec, site } = ctx;
  const ids = [...new Set(line.variantIds?.filter(isVariantId))].sort();
  if (!ids.length) return line;
  const now = Math.floor(Date.now() / 1000);
  const disabled = disabledExtensionsOf(request.headers).filter((entry) => entry.kind === 'point' && entry.name === POINT);
  const retired = retiredVersionsOf(request.headers);
  const scope = JSON.stringify([deps.scope, site.selector, line.url.origin, line.disabled, disabled, retired, site.override?.key]);
  const key = await codec.key(visit.env?.VARIANT_SECRET);
  const userId = await visit.env?.variantSubject?.();
  const passport = await codec.read(key, scope, { request, userId, now });
  const preview = overrides(new URL(request.url), ids);
  const missing = ids.filter((id) => !preview.has(id) && !passport.entries[id]);
  if (missing.length) {
    await resolveMissing(deps, ctx, { passport, missing, now });
    if (!preview.size && !site.override) visit.cookie = await codec.write(key, scope, { passport, ids, secure: line.url.protocol === 'https:' });
  }
  const pairs: string[] = [];
  for (const id of ids) {
    const branch = preview.get(id) ?? passport.entries[id]?.[0];
    if (branch) pairs.push(id + '=' + branch);
  }
  visit.variants = pairs.join(',');
  visit.preview = preview.size > 0;
  return { ...line, variants: visit.variants, variantPreview: visit.preview };
}

function entriesOf(visit: Pick<IVariantVisit, 'variants'>): [string, string][] {
  return (visit.variants ?? '').split(',').filter(Boolean).map((pair): [string, string] => {
    const at = pair.indexOf('=');
    return [pair.slice(0, at), pair.slice(at + 1)];
  });
}

/** Attrs every event of a visit with experiments carries: the vouched branches and the QA mark. */
export function variantAttrs(visit: Pick<IVariantVisit, 'variants' | 'preview'>): TTelemetryAttrs | undefined {
  if (!visit.variants) return undefined;
  return {
    [EXPERIMENTS_ATTR]: JSON.stringify(Object.fromEntries(entriesOf(visit))),
    ...(visit.preview ? { [EXPERIMENTS_PREVIEW_ATTR]: true } : {}),
  };
}

/** Count one real exposure per experiment of a shown page: SSR HTML, its 304, or the document an SPA move fetches. */
export function recordVariantExposure(visit: IVariantVisit, answered: {
  readonly telemetry?: IFactoryTelemetry; readonly method: string; readonly answer: Response;
}): void {
  const attrs = variantAttrs(visit);
  if (!answered.telemetry || !attrs || answered.method === 'HEAD') return;
  // A 304 keeps no content type; with a vouched word it can only revalidate a page document.
  if (!(answered.answer.status === 304 || (answered.answer.status === 200 && isHtmlOrDocument(answered.answer)))) return;
  for (const [experiment, branch] of entriesOf(visit)) {
    answered.telemetry.trace.step('exposure', 'route', { statusCode: answered.answer.status, attrs: { ...attrs, experiment, branch } });
  }
}
