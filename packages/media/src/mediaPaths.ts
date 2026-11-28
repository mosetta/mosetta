export const MEDIA_BRIDGE_PATH = '/__mosetta__/private/media/';

export const MEDIA_NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
};

export const MEDIA_PREVIEW_MAX_LIFETIME_MS = 7 * 86_400_000;

export const MEDIA_JSON_MAX_BYTES = 4096;
