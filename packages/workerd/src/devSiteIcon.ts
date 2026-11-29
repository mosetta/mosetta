import { ContentError } from '@mosetta/content';
import { GENERATION_PATH, ICON_PATH, iconDataPath } from '@mosetta/content/paths';
import { ICON_BYTES_MAX, pictureIcon, siteIconAddress, SiteIconError, svgIcon } from '@mosetta/content/siteIcon';
import type { TSiteIconPicture } from '@mosetta/content/siteIcon';
import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import type { DevPlanningTransport } from './devContentTransport';
import { isIconObjectKey, readBoundedStream, sha256Hex } from './devShared';
import { DevContentFailure } from './errors';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

function parsePublicIconUrl(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new SiteIconError('The picture URL is invalid.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new SiteIconError('An HTTPS picture is required.');
  }
  return url;
}

export async function fetchPublicIcon(address: string, check: () => void): Promise<ReturnType<typeof pictureIcon>> {
  let current = address;
  for (let redirects = 0; redirects < MAX_REDIRECTS; redirects++) {
    const url = parsePublicIconUrl(current);
    check();
    const response = await fetch(url, { redirect: 'manual', headers: { accept: 'image/*' } });
    if (REDIRECT_STATUSES.has(response.status) && response.headers.has('location')) {
      current = new URL(response.headers.get('location')!, url).href;
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SiteIconError('The public picture could not be read.');
    }
    const bytes = await readBoundedStream(
      response.body,
      ICON_BYTES_MAX,
      () => new SiteIconError('The picture is too large.'),
    );
    return pictureIcon(bytes, response.headers.get('content-type') ?? '', current);
  }
  throw new SiteIconError('The public picture redirects too many times.');
}

async function resolveIconPicture(ask: ISiteIconAsk, check: () => void): Promise<TSiteIconPicture> {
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

export async function planSiteIconMutation(
  transport: DevPlanningTransport,
  ask: ISiteIconAsk,
  check: () => void,
): Promise<ISiteIconResult> {
  let icon: string | null = null;
  if (ask.remove) {
    await transport.write(ICON_PATH, null);
  } else {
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
    icon = siteIconAddress(tag);
  }
  await transport.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
  transport.healthy();
  const plan = transport.plan();
  if (plan.some((write) => write.body === null || !isIconObjectKey(write.key))) {
    throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  }
  return { icon };
}
