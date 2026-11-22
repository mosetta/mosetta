// A flag for a language code — the editor's hint at a glance, never the language's name. A language
// is not a country, so a code without a region takes the country it is most often shown with; a
// code that names its region (`pt-BR`, `zh-TW`, `en-US`) takes that one. Emoji flags: nothing to
// ship, and a system without them shows the region's two letters instead.

/** the country a language is most often shown with, by its base code */
const COUNTRY_OF: Readonly<Record<string, string>> = {
  af: 'ZA', am: 'ET', ar: 'SA', az: 'AZ', be: 'BY', bg: 'BG', bn: 'BD', bs: 'BA', ca: 'ES', cs: 'CZ',
  cy: 'GB', da: 'DK', de: 'DE', el: 'GR', en: 'GB', es: 'ES', et: 'EE', eu: 'ES', fa: 'IR', fi: 'FI',
  fil: 'PH', fr: 'FR', ga: 'IE', gl: 'ES', gu: 'IN', he: 'IL', hi: 'IN', hr: 'HR', hu: 'HU', hy: 'AM',
  id: 'ID', is: 'IS', it: 'IT', ja: 'JP', ka: 'GE', kk: 'KZ', km: 'KH', kn: 'IN', ko: 'KR', ky: 'KG',
  lo: 'LA', lt: 'LT', lv: 'LV', mk: 'MK', ml: 'IN', mn: 'MN', mr: 'IN', ms: 'MY', mt: 'MT', my: 'MM',
  nb: 'NO', ne: 'NP', nl: 'NL', nn: 'NO', no: 'NO', pa: 'IN', pl: 'PL', ps: 'AF', pt: 'PT', ro: 'RO',
  ru: 'RU', si: 'LK', sk: 'SK', sl: 'SI', sq: 'AL', sr: 'RS', sv: 'SE', sw: 'KE', ta: 'IN', te: 'IN',
  tg: 'TJ', th: 'TH', tk: 'TM', tl: 'PH', tr: 'TR', uk: 'UA', ur: 'PK', uz: 'UZ', vi: 'VN', zh: 'CN',
};

/** a region's flag, from its two letters (regional indicator symbols) */
const flagOfRegion = (region: string): string => String.fromCodePoint(...[...region.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));

/** the flag shown with a language code — a globe for one the table does not know */
export function flagOf(lang: string | null | undefined): string {
  if (typeof lang !== 'string' || !lang.trim()) return '🌐';
  const [base, ...rest] = lang.toLowerCase().split(/[-_]/);
  const region = rest.find((part) => /^[a-z]{2}$/.test(part));
  if (region) return flagOfRegion(region);
  const country = COUNTRY_OF[base];
  return country ? flagOfRegion(country) : '🌐';
}
