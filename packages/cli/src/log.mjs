import { formatBytes } from '@distrojs/build';

export { formatBytes };

// Sectioned CLI log — the single tool for all output sources.
// Every source ([cli], [typescript], [esbuild], [provider], [workerd], [assets], ...) has a
// stable color; the HEADER prints once per run of lines from one source (source change → blank
// separator line + new header), the body starts on a new line with no prefixes — copying from
// the console does not drag `[typescript]` on every line. Body and header share the section
// color (header is bold); outside a TTY — plain text.
const PALETTE = {
  cli: 36, // cyan — orchestration: build summaries, dev addresses
  typescript: 34, // blue — tsc gate and the dev companion
  esbuild: 31, // red — compile errors (syntax and other hard failures, not types)
  provider: 32, // green — static provider: rebuilds, watcher, environment warnings
  workerd: 35, // magenta — render process output
  assets: 33, // yellow — build asset table
};
const FALLBACK = [96, 94, 92, 95, 93, 90];

let lastSection = null;

function colorOf(name) {
  if (PALETTE[name] != null) return PALETTE[name];
  let h = 0;
  for (const ch of name) h = ((h * 31) + ch.charCodeAt(0)) >>> 0;
  return FALLBACK[h % FALLBACK.length];
}

/**
 * No-op log sink for embedders (e.g. tests) that opt out of CLI summary chatter.
 * Errors keep their own loud channels ([esbuild], [workerd]) and are never routed here.
 */
export function silentLog() {}

/** Source logger: `const log = sectionLog('typescript'); log('line or a block\nof lines')` */
export function sectionLog(name) {
  const color = colorOf(name);
  return (text) => {
    const tty = Boolean(process.stdout.isTTY);
    const paint = (s, bold) => (tty ? `\x1b[${bold ? '1;' : ''}${color}m${s}\x1b[0m` : s);
    let out = '';
    if (lastSection !== name) {
      out += `${lastSection === null ? '' : '\n'}${paint(`[${name}]`, true)}\n`;
      lastSection = name;
    }
    for (const line of String(text).replace(/\n+$/, '').split('\n')) {
      // lines already styled (tables paint their own separators) are not repainted
      out += line.includes('\x1b[') ? `${line}\n` : `${paint(line, false)}\n`;
    }
    process.stdout.write(out);
  };
}

// table separator colors (deliberately different): vertical │ — gray, horizontal ─┼ — blue
const SEP_V_COLOR = 90;
const SEP_H_COLOR = 34;

/**
 * Aligned table with no dependencies: formatTable(['module', 'size'], [['a', '1.2 KB']]).
 * A cell may be multi-line ('component\nscript') — a logical row expands into several physical
 * ones (missing cells pad with emptiness), horizontal separators go BETWEEN logical rows,
 * vertical ones between columns on every line.
 */
export function formatTable(headers, rows) {
  const tty = Boolean(process.stdout.isTTY);
  const paint = (s, color) => (tty ? `\x1b[${color}m${s}\x1b[0m` : s);
  const expand = (row) => {
    const split = row.map((c) => String(c).split('\n'));
    const height = Math.max(...split.map((c) => c.length));
    return Array.from({ length: height }, (_, i) => split.map((c) => c[i] ?? ''));
  };
  const logical = [headers, ...rows].map(expand);
  const physical = logical.flat();
  const widths = headers.map((_, i) => Math.max(...physical.map((r) => r[i].length)));
  const sepV = paint(' │ ', SEP_V_COLOR);
  const line = (r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join(sepV).trimEnd();
  const rule = paint(widths.map((w) => '─'.repeat(w)).join('─┼─'), SEP_H_COLOR);
  const out = [];
  logical.forEach((block, i) => {
    if (i > 0) out.push(rule); // after the header and between logical rows
    out.push(...block.map(line));
  });
  return out.join('\n');
}

/**
 * Report over the LOGICAL build artifacts (report from build()): a table per distribution —
 * a row per module, facets/sizes stacked inside the row — plus a table of dependency artifacts.
 */
export function renderBuildReport(report) {
  if (!report) return null;
  const blocks = [];
  for (const d of report.distributions) {
    const total = d.modules.reduce((s, m) => s + m.facets.reduce((x, f) => x + f.bytes, 0), 0);
    const rows = d.modules.map((m) => [
      m.name,
      m.facets.map((f) => f.facet).join('\n'),
      m.facets.map((f) => formatBytes(f.bytes)).join('\n'),
      m.facets.map((f) => f.info).join('\n'),
    ]);
    blocks.push(`distribution ${d.namespace}@${d.version} — ${d.modules.length} module(s), total ${formatBytes(total)}\n`
      + formatTable(['module', 'facet', 'size', 'info'], rows));
  }
  if (report.dependencies.length) {
    const total = report.dependencies.reduce((s, r) => s + r.bytes, 0);
    const rows = [...report.dependencies]
      .sort((a, b) => b.bytes - a.bytes)
      .map((r) => [r.specifier, r.version, formatBytes(r.bytes)]);
    blocks.push(`dependencies — ${report.dependencies.length} artifact(s), total ${formatBytes(total)}\n`
      + formatTable(['dependency', 'version', 'size'], rows));
  }
  return blocks.length ? blocks.join('\n\n') : null;
}
