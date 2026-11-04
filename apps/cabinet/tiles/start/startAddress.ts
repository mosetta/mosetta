// The address a moved site is offered here, made from its own: `https://www.fluencypal.com/en` →
// `fluencypal`. Only a suggestion — the platform says whether it can be taken.

const ADDRESS_MAX = 32;

export function addressFrom(typed: string): string {
  let host = typed.trim().toLowerCase();
  if (!host) return '';
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(host) ? host : `https://${host}`).hostname;
  } catch {
    return '';
  }
  const labels = host.replace(/^www\./, '').split('.').filter(Boolean);
  const name = labels.length > 1 ? labels.slice(0, -1).join('-') : (labels[0] ?? '');
  return name.replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, ADDRESS_MAX).replace(/-+$/, '');
}
