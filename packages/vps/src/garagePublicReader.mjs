/**
 * Older release installs already share a random platform secret between init and runtime.
 * Derive a separate Garage identity on upgrade so an unchanged compose file can provision
 * the same read-only key on every restart. External S3 always uses explicitly provisioned keys.
 */
export async function legacyGaragePublicReader(platformSecret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(platformSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derive = async (label) => {
    const bytes = await crypto.subtle.sign('HMAC', key, encoder.encode(`mosetta/garage-public-read/v1/${label}`));
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
  };
  return { accessKeyId: `GK${(await derive('id')).slice(0, 24)}`, secretAccessKey: await derive('secret') };
}
