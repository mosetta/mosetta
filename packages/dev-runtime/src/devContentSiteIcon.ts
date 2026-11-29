// Site icon planning and execution helpers for `DevContentCommands`.
import { ContentError } from '@mosetta/content';
import { GENERATION_PATH, ICON_PATH, iconDataPath } from '@mosetta/content/paths';
import { ICON_BYTES_MAX, pictureIcon, siteIconAddress, SiteIconError, svgIcon } from '@mosetta/content/siteIcon';
import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import { DevDiskTransport, DevPlanningTransport } from './devContentTransport';
import type { IDevContentPersistence, IDevStorage, IOperation, IState } from './devContentTransport';
import { isIconStorageKey, readBoundedStream, sha256Hex } from './devUtils';
import { DevContentFailure } from './errors';

export interface ISiteIconExecutionContext {
  readonly persistence: IDevContentPersistence;
  readonly root: string;
  readonly env: IDevStorage['env'];
  readonly check: () => void;
  readonly state: IState;
}

async function fetchPublicIcon(address: string, check: () => void): Promise<ReturnType<typeof pictureIcon>> {
  let current = address;
  for (let redirects = 0; redirects < 5; redirects += 1) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      throw new SiteIconError('The picture URL is invalid.');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw new SiteIconError('An HTTPS picture is required.');
    }
    check();
    const response = await fetch(url, { redirect: 'manual', headers: { accept: 'image/*' } });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
      current = new URL(response.headers.get('location')!, url).href;
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SiteIconError('The public picture could not be read.');
    }
    const bytes = await readBoundedStream(response.body, ICON_BYTES_MAX);
    if (bytes === null) throw new SiteIconError('The picture is too large.');
    return pictureIcon(bytes, response.headers.get('content-type') ?? '', current);
  }
  throw new SiteIconError('The public picture redirects too many times.');
}

async function resolveIconPicture(
  ask: NonNullable<ReturnType<typeof siteIconAskOf>>,
  check: () => void,
): Promise<ReturnType<typeof svgIcon>> {
  if (ask.svg !== undefined) return svgIcon(ask.svg);
  if (ask.picture) {
    try {
      const decoded = Uint8Array.from(atob(ask.picture.base64), (one) => one.charCodeAt(0));
      return pictureIcon(decoded, ask.picture.type);
    } catch {
      throw new SiteIconError('The picture is invalid.');
    }
  }
  if (ask.url) return fetchPublicIcon(ask.url, check);
  throw new SiteIconError('Supply an SVG, picture or public URL. Local drawing is not configured.');
}

async function planSiteIcon(
  ask: NonNullable<ReturnType<typeof siteIconAskOf>>,
  transport: DevPlanningTransport,
  check: () => void,
): Promise<string | null> {
  if (ask.remove) {
    await transport.write(ICON_PATH, null);
    return null;
  }
  const picture = await resolveIconPicture(ask, check);
  const words = 'svg' in picture ? picture.svg : picture.base64;
  const tag = (await sha256Hex(`${picture.type}\n${words}`)).slice(0, 12);
  const key = iconDataPath(tag);
  const bytes = JSON.stringify(picture);
  const before = await transport.bytes(key);
  if (before !== null && before !== bytes) {
    throw new ContentError('CONFLICT', 'An immutable icon name has different bytes.');
  }
  if (before === null) await transport.writeBytes(key, bytes);
  await transport.write(ICON_PATH, { tag, type: picture.type });
  return siteIconAddress(tag);
}

/** Plans and applies a managed-local site icon update atomically against `DevIconObjects`. */
export async function executeSiteIconOperation(
  raw: ISiteIconAsk,
  ctx: ISiteIconExecutionContext,
): Promise<ISiteIconResult> {
  const ask = siteIconAskOf(raw);
  if (!ask) throw new DevContentFailure(400, 'INVALID_REQUEST');
  const { persistence, root, env, check, state } = ctx;
  const operation: IOperation = {
    id: crypto.randomUUID(),
    action: 'site-icon',
    target: { resourceId: 'fixed-site-icon', incarnation: root, accessVersion: 1 },
    state: 'planning',
    progress: 0,
  };
  state.operations.push(operation);
  state.active = operation.id;
  persistence.write(state);
  const transport = new DevPlanningTransport(new DevDiskTransport({ env, check }));
  try {
    const icon = await planSiteIcon(ask, transport, check);
    await transport.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
    transport.healthy();
    const plan = transport.plan();
    if (plan.some((write) => write.body === null || !isIconStorageKey(write.key))) {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
    operation.plan = plan;
    operation.digest = await sha256Hex(JSON.stringify(plan));
    operation.state = 'executing';
    persistence.write(state);
    for (const write of plan) {
      check();
      await transport.apply(write);
      operation.progress += 1;
      persistence.write(state);
    }
    operation.state = 'completed';
    state.active = null;
    persistence.write(state);
    return { icon };
  } catch (error) {
    const definite = operation.state === 'planning'
      && (error instanceof SiteIconError || error instanceof ContentError)
      && !transport.failed;
    operation.state = definite ? 'cancelled' : 'uncertain';
    state.active = definite ? null : operation.id;
    try {
      persistence.write(state);
    } catch {
      // safe: the prior active reservation still blocks every writer.
    }
    throw new DevContentFailure(definite ? 400 : 503, definite ? 'INVALID_ICON' : 'LOCAL_CONTENT_UNCERTAIN');
  }
}
