// Deterministic OKLCH + WCAG AA color math and theme palette validator.
// Validates token completeness, readability contrast (WCAG AA), neutral surface discipline,
// hover/accent hue alignment, and chromatic clash prevention across all defined themes.

export const REQUIRED_PLATFORM_THEME_TOKENS = [
  '--nc-bg',
  '--nc-surface',
  '--nc-surface-2',
  '--nc-surface-hover',
  '--nc-surface-strong',
  '--nc-backdrop',
  '--nc-border',
  '--nc-border-strong',
  '--nc-ink',
  '--nc-muted',
  '--nc-subtle',
  '--nc-accent',
  '--nc-accent-hover',
  '--nc-accent-ink',
  '--nc-accent-soft',
  '--nc-accent-border',
  '--nc-focus-outline',
  '--nc-focus-ring',
  '--nc-focus-shadow',
  '--nc-info',
  '--nc-info-soft',
  '--nc-info-border',
  '--nc-info-ink',
  '--nc-success',
  '--nc-success-soft',
  '--nc-success-border',
  '--nc-success-ink',
  '--nc-warning',
  '--nc-warning-soft',
  '--nc-warning-border',
  '--nc-warning-ink',
  '--nc-danger',
  '--nc-danger-hover',
  '--nc-danger-soft',
  '--nc-danger-border',
  '--nc-danger-ink',
  '--nc-purple',
  '--nc-purple-soft',
  '--nc-purple-border',
  '--nc-code-bg',
  '--nc-code-bar',
  '--nc-code-fg',
  '--nc-tok-comment',
  '--nc-tok-string',
  '--nc-tok-keyword',
  '--nc-tok-type',
  '--nc-tok-number',
  '--nc-tok-key',
  '--nc-inspector-select',
  '--nc-inspector-select-soft',
  '--nc-inspector-pick',
  '--nc-inspector-pick-soft',
  '--nc-inspector-child',
  '--nc-inspector-child-soft',
  '--nc-inspector-remove',
  '--nc-inspector-remove-hover',
  '--nc-shadow-sm',
  '--nc-shadow',
  '--nc-shadow-lg',
  '--dui-background',
  '--dui-foreground',
  '--dui-card',
  '--dui-card-foreground',
  '--dui-primary',
  '--dui-primary-foreground',
  '--dui-secondary',
  '--dui-secondary-foreground',
  '--dui-muted',
  '--dui-muted-foreground',
  '--dui-accent',
  '--dui-accent-foreground',
  '--dui-destructive',
  '--dui-destructive-foreground',
  '--dui-border',
  '--dui-input',
  '--dui-ring',
];

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function srgbChannelToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgbChannel(c) {
  const clamped = clamp01(c);
  return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
}

function parseHexColor(raw) {
  const hex = raw.slice(1);
  if (hex.length === 3 || hex.length === 4) {
    const r = parseInt(hex[0] + hex[0], 16) / 255;
    const g = parseInt(hex[1] + hex[1], 16) / 255;
    const b = parseInt(hex[2] + hex[2], 16) / 255;
    const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  return null;
}

function parseAlpha(token) {
  if (!token) return 1;
  const trimmed = token.trim();
  if (trimmed.endsWith('%')) return clamp01(parseFloat(trimmed) / 100);
  const num = parseFloat(trimmed);
  return Number.isFinite(num) ? clamp01(num) : 1;
}

function parseRgbFunction(body) {
  const [rgbPart, alphaPart] = body.split('/');
  const parts = rgbPart.includes(',') ? rgbPart.split(',') : rgbPart.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const channels = parts.slice(0, 3).map((part) => {
    const t = part.trim();
    if (t.endsWith('%')) return clamp01(parseFloat(t) / 100);
    return clamp01(parseFloat(t) / 255);
  });
  if (channels.some((c) => !Number.isFinite(c))) return null;
  const alphaToken = alphaPart ?? parts[3];
  return { r: channels[0], g: channels[1], b: channels[2], a: parseAlpha(alphaToken) };
}

function hslToRgb(hDeg, s, l) {
  const h = ((hDeg % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (h < 60) [rp, gp, bp] = [c, x, 0];
  else if (h < 120) [rp, gp, bp] = [x, c, 0];
  else if (h < 180) [rp, gp, bp] = [0, c, x];
  else if (h < 240) [rp, gp, bp] = [0, x, c];
  else if (h < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  return { r: clamp01(rp + m), g: clamp01(gp + m), b: clamp01(bp + m) };
}

function parseHslFunction(body) {
  const [hslPart, alphaPart] = body.split('/');
  const parts = hslPart.includes(',') ? hslPart.split(',') : hslPart.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const h = parseFloat(parts[0]);
  const s = parseFloat(parts[1]) / 100;
  const l = parseFloat(parts[2]) / 100;
  if (![h, s, l].every(Number.isFinite)) return null;
  const rgb = hslToRgb(h, clamp01(s), clamp01(l));
  return { ...rgb, a: parseAlpha(alphaPart ?? parts[3]) };
}

function oklchToSrgb(L, C, H) {
  const rad = (H * Math.PI) / 180;
  const a = C * Math.cos(rad);
  const b = C * Math.sin(rad);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return { r: linearToSrgbChannel(lr), g: linearToSrgbChannel(lg), b: linearToSrgbChannel(lb) };
}

function parseOklchFunction(body) {
  const [lchPart, alphaPart] = body.split('/');
  const parts = lchPart.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const rawL = parts[0].trim();
  const L = rawL.endsWith('%') ? parseFloat(rawL) / 100 : parseFloat(rawL);
  const C = parseFloat(parts[1]);
  const H = parseFloat(parts[2]);
  if (![L, C, H].every(Number.isFinite)) return null;
  const rgb = oklchToSrgb(L, C, H);
  return { ...rgb, a: parseAlpha(alphaPart) };
}

export function parseCssColor(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('#')) return parseHexColor(trimmed);
  const fnMatch = trimmed.match(/^(rgba?|hsla?|oklch)\(([^)]+)\)$/i);
  if (!fnMatch) return null;
  const fn = fnMatch[1].toLowerCase();
  if (fn === 'rgb' || fn === 'rgba') return parseRgbFunction(fnMatch[2]);
  if (fn === 'hsl' || fn === 'hsla') return parseHslFunction(fnMatch[2]);
  if (fn === 'oklch') return parseOklchFunction(fnMatch[2]);
  return null;
}

export function compositeOver(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

export function relativeLuminance(color) {
  return (
    0.2126 * srgbChannelToLinear(color.r)
    + 0.7152 * srgbChannelToLinear(color.g)
    + 0.0722 * srgbChannelToLinear(color.b)
  );
}

export function contrastRatio(fg, bg) {
  const opaqueBg = bg.a < 1 ? compositeOver(bg, { r: 1, g: 1, b: 1, a: 1 }) : bg;
  const opaqueFg = fg.a < 1 ? compositeOver(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(opaqueFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function srgbToOklch(color) {
  const lr = srgbChannelToLinear(color.r);
  const lg = srgbChannelToLinear(color.g);
  const lb = srgbChannelToLinear(color.b);
  const l_ = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m_ = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s_ = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
  const b = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;
  const C = Math.hypot(a, b);
  let H = (Math.atan2(b, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L, C, H };
}

export function hueDistance(h1, h2) {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/** Extracts `[data-theme='<name>'] { ... }` blocks and their `--token: value` maps from CSS. */
export function extractThemeBlocks(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const themes = new Map();
  const blockRe = /\[data-theme=['"]([^'"]+)['"]\]\s*\{([^}]*)\}/g;
  for (const match of clean.matchAll(blockRe)) {
    const name = match[1];
    const tokens = themes.get(name) ?? {};
    for (const decl of match[2].split(';')) {
      const colon = decl.indexOf(':');
      if (colon <= 0) continue;
      const key = decl.slice(0, colon).trim();
      const val = decl.slice(colon + 1).trim();
      if (key.startsWith('--')) tokens[key] = val;
    }
    themes.set(name, tokens);
  }
  return themes;
}

/** Extracts a single CSS block's `--token: value` map by exact selector substring. */
export function extractTokensFromBlock(css, selectorHint) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = {};
  for (const part of clean.split('}')) {
    const idx = part.indexOf('{');
    if (idx < 0) continue;
    const selector = part.slice(0, idx).trim();
    if (!selector.includes(selectorHint)) continue;
    for (const decl of part.slice(idx + 1).split(';')) {
      const colon = decl.indexOf(':');
      if (colon <= 0) continue;
      const key = decl.slice(0, colon).trim();
      const val = decl.slice(colon + 1).trim();
      if (key.startsWith('--')) tokens[key] = val;
    }
  }
  return tokens;
}

export function resolveTokenValue(tokens, name, depth = 0) {
  if (depth > 8) return null;
  const raw = tokens[name];
  if (!raw) return null;
  const varMatch = raw.match(/^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)$/);
  if (varMatch) {
    const resolved = resolveTokenValue(tokens, varMatch[1], depth + 1);
    return resolved ?? (varMatch[2]?.trim() ?? null);
  }
  return raw;
}

function resolveColor(tokens, name, errors, themeName) {
  const resolved = resolveTokenValue(tokens, name);
  if (!resolved) {
    errors.push(`[${themeName}] missing or unresolved token ${name}`);
    return null;
  }
  const color = parseCssColor(resolved);
  if (!color) {
    errors.push(`[${themeName}] token ${name} = "${resolved}" is not a parseable color`);
    return null;
  }
  return color;
}

function checkContrast(themeName, label, fg, bg, minRatio, errors) {
  if (!fg || !bg) return;
  const ratio = contrastRatio(fg, bg);
  if (ratio < minRatio) {
    errors.push(`[${themeName}] contrast ${label} is ${ratio.toFixed(2)}:1 (requires >= ${minRatio.toFixed(1)}:1)`);
  }
}

function checkHueRange(themeName, name, oklch, ranges, errors) {
  const inRange = ranges.some(([min, max]) => oklch.H >= min && oklch.H <= max);
  if (!inRange) {
    errors.push(`[${themeName}] ${name} hue ${oklch.H.toFixed(1)}deg is outside expected semantic range`);
  }
}

/**
 * Validates a single NovaContour platform theme token map against completeness,
 * WCAG AA readability, OKLCH neutral surface discipline, and harmony/clash rules.
 */
export function validatePlatformTheme(themeName, tokens) {
  const errors = [];

  for (const required of REQUIRED_PLATFORM_THEME_TOKENS) {
    if (!tokens[required]) {
      errors.push(`[${themeName}] missing required token ${required}`);
    } else if (/^var\(/.test(tokens[required]) && !resolveTokenValue(tokens, required)) {
      errors.push(`[${themeName}] unresolved var() reference in ${required}: ${tokens[required]}`);
    }
  }

  const c = (name) => resolveColor(tokens, name, errors, themeName);
  const bg = c('--nc-bg');
  const surface = c('--nc-surface');
  const surface2 = c('--nc-surface-2');
  const surfaceHover = c('--nc-surface-hover');
  const ink = c('--nc-ink');
  const muted = c('--nc-muted');
  const subtle = c('--nc-subtle');
  const accent = c('--nc-accent');
  const accentHover = c('--nc-accent-hover');
  const accentInk = c('--nc-accent-ink');
  const info = c('--nc-info');
  const success = c('--nc-success');
  const warning = c('--nc-warning');
  const danger = c('--nc-danger');
  const dangerHover = c('--nc-danger-hover');
  const dangerInk = c('--nc-danger-ink');
  const purple = c('--nc-purple');
  const codeBg = c('--nc-code-bg');
  const codeFg = c('--nc-code-fg');
  const tokComment = c('--nc-tok-comment');
  const borderStrong = c('--nc-border-strong');

  // 1. WCAG AA contrast checks (text >= 4.5:1, UI elements >= 3.0:1).
  checkContrast(themeName, 'ink on bg', ink, bg, 4.5, errors);
  checkContrast(themeName, 'ink on surface', ink, surface, 4.5, errors);
  checkContrast(themeName, 'ink on surface-2', ink, surface2, 4.5, errors);
  checkContrast(themeName, 'ink on surface-hover', ink, surfaceHover, 4.5, errors);
  checkContrast(themeName, 'muted on bg', muted, bg, 4.5, errors);
  checkContrast(themeName, 'muted on surface', muted, surface, 4.5, errors);
  checkContrast(themeName, 'muted on surface-2', muted, surface2, 4.5, errors);
  checkContrast(themeName, 'subtle on bg', subtle, bg, 4.5, errors);
  checkContrast(themeName, 'subtle on surface', subtle, surface, 4.5, errors);
  checkContrast(themeName, 'subtle on surface-2', subtle, surface2, 4.5, errors);
  checkContrast(themeName, 'accent-ink on accent', accentInk, accent, 4.5, errors);
  checkContrast(themeName, 'accent-ink on accent-hover', accentInk, accentHover, 4.5, errors);
  checkContrast(themeName, 'danger-ink on danger', dangerInk, danger, 4.5, errors);
  checkContrast(themeName, 'danger-ink on danger-hover', dangerInk, dangerHover, 4.5, errors);
  checkContrast(themeName, 'accent on bg', accent, bg, 4.5, errors);
  checkContrast(themeName, 'accent on surface', accent, surface, 4.5, errors);
  checkContrast(themeName, 'accent on surface-2', accent, surface2, 3.0, errors);
  checkContrast(themeName, 'info on surface', info, surface, 4.5, errors);
  checkContrast(themeName, 'success on surface', success, surface, 4.5, errors);
  checkContrast(themeName, 'warning on surface', warning, surface, 4.5, errors);
  checkContrast(themeName, 'danger on surface', danger, surface, 4.5, errors);
  checkContrast(themeName, 'purple on surface', purple, surface, 4.5, errors);
  checkContrast(themeName, 'code-fg on code-bg', codeFg, codeBg, 4.5, errors);
  checkContrast(themeName, 'tok-comment on code-bg', tokComment, codeBg, 4.5, errors);
  checkContrast(themeName, 'border-strong on surface', borderStrong, surface, 1.35, errors);

  // 2. OKLCH Neutral surface & polarity discipline.
  const neutrals = [
    ['--nc-bg', bg],
    ['--nc-surface', surface],
    ['--nc-surface-2', surface2],
    ['--nc-surface-hover', surfaceHover],
    ['--nc-ink', ink],
    ['--nc-muted', muted],
    ['--nc-subtle', subtle],
  ];
  for (const [tokenName, color] of neutrals) {
    if (!color) continue;
    const lch = srgbToOklch(color);
    if (lch.C > 0.045) {
      errors.push(`[${themeName}] neutral token ${tokenName} has chroma C=${lch.C.toFixed(3)} > 0.045 (surface/text must stay neutral)`);
    }
  }

  if (bg && surface && ink) {
    const bgL = srgbToOklch(bg).L;
    const inkL = srgbToOklch(ink).L;
    if (themeName === 'dark') {
      if (bgL > 0.32) errors.push(`[${themeName}] dark bg lightness L=${bgL.toFixed(3)} > 0.32`);
      if (inkL < 0.80) errors.push(`[${themeName}] dark ink lightness L=${inkL.toFixed(3)} < 0.80`);
    } else if (themeName === 'light') {
      if (bgL < 0.88) errors.push(`[${themeName}] light bg lightness L=${bgL.toFixed(3)} < 0.88`);
      if (inkL > 0.30) errors.push(`[${themeName}] light ink lightness L=${inkL.toFixed(3)} > 0.30`);
    }
  }

  // 3. OKLCH Palette Harmony & Chromatic Clash guards.
  if (accent && accentHover) {
    const a1 = srgbToOklch(accent);
    const a2 = srgbToOklch(accentHover);
    const drift = hueDistance(a1.H, a2.H);
    if (a1.C > 0.03 && a2.C > 0.03 && drift > 18) {
      errors.push(`[${themeName}] accent/accent-hover hue clash: ΔH=${drift.toFixed(1)}deg > 18deg`);
    }
    if (Math.abs(a1.C - a2.C) > 0.07) {
      errors.push(`[${themeName}] accent/accent-hover chroma jump: ΔC=${Math.abs(a1.C - a2.C).toFixed(3)} > 0.07`);
    }
    if (a1.C > 0.26 || a2.C > 0.26) {
      errors.push(`[${themeName}] accent chroma exceeds 0.26 harmony ceiling`);
    }
  }

  if (danger && dangerHover) {
    const d1 = srgbToOklch(danger);
    const d2 = srgbToOklch(dangerHover);
    const drift = hueDistance(d1.H, d2.H);
    if (drift > 18) {
      errors.push(`[${themeName}] danger/danger-hover hue clash: ΔH=${drift.toFixed(1)}deg > 18deg`);
    }
  }

  // Prevent garish high-chroma foreground on high-chroma opposite-hue background.
  const clashPairs = [
    ['accent on bg', accent, bg],
    ['accent-ink on accent', accentInk, accent],
    ['danger on bg', danger, bg],
    ['danger-ink on danger', dangerInk, danger],
  ];
  for (const [label, fg, bgCol] of clashPairs) {
    if (!fg || !bgCol) continue;
    const fLch = srgbToOklch(fg);
    const bLch = srgbToOklch(bgCol);
    if (fLch.C > 0.08 && bLch.C > 0.08 && hueDistance(fLch.H, bLch.H) > 60) {
      errors.push(`[${themeName}] chromatic clash on ${label} (fg C=${fLch.C.toFixed(2)}, bg C=${bLch.C.toFixed(2)}, ΔH=${hueDistance(fLch.H, bLch.H).toFixed(0)}deg)`);
    }
  }

  // Semantic status hue sanity.
  if (danger) checkHueRange(themeName, '--nc-danger', srgbToOklch(danger), [[0, 45], [340, 360]], errors);
  if (warning) checkHueRange(themeName, '--nc-warning', srgbToOklch(warning), [[50, 105]], errors);
  if (success) checkHueRange(themeName, '--nc-success', srgbToOklch(success), [[130, 185]], errors);
  if (info) checkHueRange(themeName, '--nc-info', srgbToOklch(info), [[215, 275]], errors);

  return { ok: errors.length === 0, errors };
}

export function validatePlatformThemeCss(css) {
  const blocks = extractThemeBlocks(css);
  const errors = [];
  if (!blocks.has('dark')) errors.push('platform-theme.css must define [data-theme="dark"]');
  if (!blocks.has('light')) errors.push('platform-theme.css must define [data-theme="light"]');
  for (const [name, tokens] of blocks.entries()) {
    const res = validatePlatformTheme(name, tokens);
    errors.push(...res.errors);
  }
  return { ok: errors.length === 0, themes: [...blocks.keys()], errors };
}

export function validateDuiThemeCss(css) {
  const tokens = extractTokensFromBlock(css, '.dui-root');
  const errors = [];
  const resolveDui = (name) => {
    const raw = tokens[name];
    if (!raw) {
      errors.push(`[dui-root] missing token ${name}`);
      return null;
    }
    const fallback = raw.match(/^var\([^,]+,\s*([^)]+)\)$/)?.[1]?.trim() ?? raw;
    const color = parseCssColor(fallback);
    if (!color) {
      errors.push(`[dui-root] unparseable color in ${name}: ${raw}`);
      return null;
    }
    return color;
  };
  const bg = resolveDui('--dui-background');
  const fg = resolveDui('--dui-foreground');
  const primary = resolveDui('--dui-primary');
  const primaryFg = resolveDui('--dui-primary-foreground');
  const muted = resolveDui('--dui-muted');
  const mutedFg = resolveDui('--dui-muted-foreground');
  const destructive = resolveDui('--dui-destructive');
  const destructiveFg = resolveDui('--dui-destructive-foreground');
  checkContrast('dui-root', 'foreground on background', fg, bg, 4.5, errors);
  checkContrast('dui-root', 'primary-foreground on primary', primaryFg, primary, 4.5, errors);
  checkContrast('dui-root', 'muted-foreground on background', mutedFg, bg, 4.5, errors);
  checkContrast('dui-root', 'muted-foreground on muted', mutedFg, muted, 4.0, errors);
  checkContrast('dui-root', 'destructive-foreground on destructive', destructiveFg, destructive, 4.5, errors);
  return { ok: errors.length === 0, errors };
}

export function validateStorytellingThemeCss(css) {
  const tokens = extractTokensFromBlock(css, '.st-hero');
  const errors = [];
  const get = (name) => resolveColor(tokens, name, errors, 'storytelling');
  const paper = get('--st-paper');
  const paperInk = get('--st-paper-ink');
  const paperMuted = get('--st-paper-muted');
  const bg = get('--st-bg');
  const surface = get('--st-surface');
  const ink = get('--st-ink');
  const muted = get('--st-muted');
  const sand = get('--st-sand');
  checkContrast('storytelling', 'paper-ink on paper', paperInk, paper, 4.5, errors);
  checkContrast('storytelling', 'paper-muted on paper', paperMuted, paper, 4.5, errors);
  checkContrast('storytelling', 'ink on bg', ink, bg, 4.5, errors);
  checkContrast('storytelling', 'ink on surface', ink, surface, 4.5, errors);
  checkContrast('storytelling', 'muted on bg', muted, bg, 4.5, errors);
  checkContrast('storytelling', 'muted on surface', muted, surface, 4.5, errors);
  checkContrast('storytelling', 'bg on sand', bg, sand, 4.5, errors);
  return { ok: errors.length === 0, errors };
}
