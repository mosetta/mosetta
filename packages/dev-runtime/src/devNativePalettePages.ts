import { parseReleaseManifestKey, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { SystemPageError } from '@mosetta/host-platform/dev-palettes';
import type { IDevContentEnv, IDevContentPrincipal } from './devContentProject';
import { requireDevContentProject } from './devContentReads';
import { DevContentFailure } from './errors';
import { noStoreJson } from './devUtils';

export const DEV_NATIVE_PALETTE_ACTIONS = new Set(['managedReleaseOffer', 'managedReleaseInstall', 'managedReleasePlan', 'managedReleaseApply']);

export type TDevNativePalettePolicy = (palette: string, version: string) => Promise<{
  readonly serverAllowed: boolean;
  readonly needsConsent: boolean;
}>;

interface IDevNativePaletteCommand {
  readonly env: IDevContentEnv;
  readonly principal: IDevContentPrincipal;
  readonly origin: string;
  readonly action: string;
  readonly input: Record<string, unknown>;
  readonly policy?: TDevNativePalettePolicy;
}

async function readBundle(env: IDevContentEnv, key: string): Promise<Uint8Array | null> {
  const res = await env.FILES?.fetch(`http://files/current/public/${key.replace(/manifest\.json$/, 'site-pages.json')}`);
  if (!res?.ok) {
    await res?.body?.cancel();
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}

function selectedRelease(input: Record<string, unknown>): { palette: string; version: string; key: string } {
  const { palette, version } = input;
  if (typeof palette !== 'string' || typeof version !== 'string') throw new DevContentFailure(400, 'INVALID_REQUEST');
  const key = releaseManifestKeyOf(palette, version);
  const selected = parseReleaseManifestKey(key);
  if (selected?.pkg !== palette || selected.version !== version) throw new DevContentFailure(400, 'INVALID_REQUEST');
  return { palette, version, key };
}

/** Local authoring reads the same versioned release documents that are packed for push. */
export async function handleDevNativePalettePages(command: IDevNativePaletteCommand): Promise<Response> {
  const { action, input, env, principal, policy, origin } = command;
  const { palette, version, key } = selectedRelease(input);
  const project = requireDevContentProject(env);
  const [pages, decision] = await Promise.all([readBundle(env, key), policy?.(palette, version)]);
  const bundle = { native: true as const, url: `${origin}/`, pin: { palette, version }, pages };
  const allowServerActions = decision?.serverAllowed === true;
  try {
    if (action === 'managedReleaseOffer') {
      const offer = pages ? await project.reviewPalettePages(principal, bundle) : null;
      return noStoreJson(200, { ok: true, pages: offer, serverAllowed: allowServerActions });
    }
    if (decision?.needsConsent) return noStoreJson(200, { ok: false, code: 'CAPABILITY_CONSENT_REQUIRED', message: 'Review the palette’s required capabilities first' });
    if (action === 'managedReleaseInstall' && (!pages || !input.pages)) {
      return noStoreJson(200, { ok: false, code: 'MISSING_ARTIFACT', message: 'This palette version has no selected page bundle' });
    }
    const managed = await project.applyPalettePages(principal, bundle, {
      allowServerActions, selection: input.pages, dryRun: action === 'managedReleasePlan',
    });
    return noStoreJson(200, { ok: true, managed });
  } catch (error) {
    if (error instanceof SystemPageError) return noStoreJson(200, { ok: false, code: error.code, message: error.message });
    throw error;
  }
}
