export interface IScriptSettings {
  /** the script's address; empty → nothing is written */
  readonly src: string;
  /** extra attributes, one `name=value` per line (data-website-id=…, data-domain=…) */
  readonly attributes: string;
}

/** `name=value` lines → attributes; names are validated, values taken as they are */
export function parseAttributes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim();
    if (!/^[a-zA-Z][\w:-]*$/.test(name) || /^on/i.test(name) || name === 'src') continue;
    out[name] = line.slice(at + 1).trim();
  }
  return out;
}
