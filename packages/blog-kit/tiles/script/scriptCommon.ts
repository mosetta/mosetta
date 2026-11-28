export interface IScriptSettings {
  /** the script's address; empty → nothing is written */
  readonly src: string;
  /** extra attributes, one `name=value` per line (data-website-id=…, data-domain=…) */
  readonly attributes: string;
}

const HTTPS_URL_RE = /^https:\/\//;
const SAFE_ATTR_NAME_RE = /^[a-zA-Z][\w:-]*$/;
const EVENT_HANDLER_RE = /^on/i;

/**
 * Validation and attribute parsing for external `<script>` tags inserted into `<head>`.
 */
export class ScriptTag {
  /** Whether `src` is a non-empty `https://` URL. */
  static isValidSrc(src: string): boolean {
    return HTTPS_URL_RE.test(src.trim());
  }

  /** Parses `name=value` lines into safe HTML attributes, dropping `src` and `on*` handlers. */
  static parseAttributes(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
      const at = line.indexOf('=');
      if (at <= 0) continue;
      const name = line.slice(0, at).trim();
      if (!SAFE_ATTR_NAME_RE.test(name) || EVENT_HANDLER_RE.test(name) || name === 'src') continue;
      out[name] = line.slice(at + 1).trim();
    }
    return out;
  }

  /** Builds the complete head `<script>` attribute map, or `null` when `src` is not valid `https://`. */
  static buildHeadAttributes(src: string, attributes: string): Record<string, string> | null {
    const trimmed = src.trim();
    if (!ScriptTag.isValidSrc(trimmed)) return null;
    return { src: trimmed, defer: '', ...ScriptTag.parseAttributes(attributes) };
  }
}

/** @deprecated Use `ScriptTag.parseAttributes(text)` instead. */
export function parseAttributes(text: string): Record<string, string> {
  return ScriptTag.parseAttributes(text);
}
