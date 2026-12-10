/**
 * @doc mosetta logs
 *
 * `mosetta logs [--site <url-or-subdomain>] [--trace <id>] [--level <level>] [--stage <stage>]
 * [--q <expr>] [--limit <n>] [--tail] [--aggregate] [--raw] [--json]` — reads project telemetry
 * events, external ServerAction failures, SSR degraded errors, and symbolicated stack traces from
 * the site's `/__mosetta__/telemetry` endpoint using the signed-in owner/editor credentials.
 */
import fs from 'node:fs';
import path from 'node:path';
import { installationOf, publishTargetOf, tokenFor } from './login.mjs';

const BOOLEAN_FLAGS = new Set(['--tail', '--aggregate', '--raw', '--json', '--help', '-h']);

/** Parses CLI arguments for `mosetta logs`. */
export function parseLogsArgs(args) {
  const out = {
    site: undefined,
    cabinet: undefined,
    target: 'default',
    trace: undefined,
    level: undefined,
    stage: undefined,
    q: undefined,
    from: undefined,
    to: undefined,
    limit: 50,
    tail: false,
    aggregate: false,
    raw: false,
    json: false,
    help: false,
    token: undefined,
  };
  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--help' || word === '-h') {
      out.help = true;
      continue;
    }
    if (BOOLEAN_FLAGS.has(word)) {
      out[word.slice(2)] = true;
      continue;
    }
    if (word.startsWith('--') && i + 1 < args.length) {
      const key = word.slice(2);
      const val = args[++i];
      if (key === 'limit') {
        const parsed = Number(val);
        if (Number.isFinite(parsed) && parsed > 0) out.limit = Math.min(500, Math.trunc(parsed));
      } else if (key in out) {
        out[key] = val;
      }
    }
  }
  return out;
}

function readPackageSiteFallback(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (typeof pkg?.name === 'string' && pkg.name.trim()) {
      const raw = pkg.name.trim();
      return raw.includes('/') ? raw.split('/').pop() : raw;
    }
  } catch {
    // safe: missing or unreadable package.json falls back to explicit --site
  }
  return null;
}

function resolveProjectsDomain(cabinetOrigin) {
  const host = new URL(cabinetOrigin).hostname.replace(/^platform\./, '');
  if (host === 'mosetta.org') return 'mosetta.app';
  return host;
}

/** Resolves the target site's HTTPS origin from `--site`, `.mosetta/publish.json`, or `package.json`. */
export function resolveLogsSiteOrigin(root, options = {}) {
  const explicit = options.site?.trim();
  if (explicit && /^https?:\/\//i.test(explicit)) {
    return new URL(explicit).origin;
  }
  const pubTarget = publishTargetOf(root, options.target ?? 'default');
  const cabinetOrigin = options.cabinet?.trim() || pubTarget?.cabinet || 'https://platform.mosetta.org';
  const subdomain = explicit || pubTarget?.project || readPackageSiteFallback(root);
  if (!subdomain) {
    throw new Error('logs: specify --site <https://site.domain | subdomain> or configure .mosetta/publish.json');
  }
  const domain = resolveProjectsDomain(cabinetOrigin);
  return `https://${subdomain}.${domain}`;
}

function deriveCabinetFromSite(siteOrigin) {
  const parsed = new URL(siteOrigin);
  const parts = parsed.hostname.split('.');
  if (parts.length < 3) return null;
  const rootDomain = parts.slice(1).join('.');
  const platformDomain = rootDomain === 'mosetta.app' ? 'mosetta.org' : rootDomain;
  return `${parsed.protocol}//platform.${platformDomain}${parsed.port ? `:${parsed.port}` : ''}`;
}

async function resolveAuthToken(root, options, siteOrigin) {
  if (options.token?.trim()) return options.token.trim();
  const env = options.env ?? process.env;
  const envToken = env.MOSETTA_TOKEN?.trim();
  if (envToken) return envToken;
  let pubCabinet = null;
  try {
    pubCabinet = publishTargetOf(root, options.target ?? 'default', { cabinet: options.cabinet }, env)?.cabinet ?? null;
  } catch {
    // safe: allow direct --site / --cabinet usage outside a linked project
  }
  const cabinet = options.cabinet?.trim() || env.MOSETTA_CABINET?.trim() || pubCabinet || (siteOrigin ? deriveCabinetFromSite(siteOrigin) : null);
  if (!cabinet) return null;
  const stored = await tokenFor(installationOf(cabinet), { dir: options.dir, env });
  return stored?.token ?? null;
}

function buildTelemetryUrl(siteOrigin, options) {
  const sub = options.aggregate ? 'aggregate' : options.tail ? 'tail' : 'query';
  const url = new URL(`/__mosetta__/telemetry/${sub}`, siteOrigin);
  if (options.trace) url.searchParams.set('traceId', options.trace);
  if (options.level) url.searchParams.set('level', options.level);
  if (options.stage) url.searchParams.set('stage', options.stage);
  if (options.q) url.searchParams.set('q', options.q);
  if (options.from) url.searchParams.set('from', options.from);
  if (options.to) url.searchParams.set('to', options.to);
  if (!options.aggregate && !options.tail) {
    url.searchParams.set('limit', String(options.limit ?? 50));
    url.searchParams.set('symbolicate', options.raw ? '0' : '1');
  }
  return url;
}

/** Formats a single telemetry event (including symbolicated stack + source context) for terminal output. */
export function formatLogEventLines(ev, options = {}) {
  const lines = [];
  const level = String(ev.level || 'info').toUpperCase().padEnd(5);
  const stage = String(ev.stage || 'worker').padEnd(6);
  const tile = ev.tileName
    ? ` [${ev.tileBrand ? `${ev.tileBrand}/` : ''}${ev.tileName}${ev.tileVersion ? `@${ev.tileVersion}` : ''}${ev.tileSide ? `:${ev.tileSide}` : ''}]`
    : '';
  const status = ev.statusCode ? ` status=${ev.statusCode}` : '';
  const dur = ev.durationMs ? ` ${Math.round(ev.durationMs)}ms` : '';
  const trace = ev.traceId ? ` trace=${ev.traceId}` : '';
  const msg = ev.message ? ` — ${ev.message}` : '';
  lines.push(`${ev.ts} ${level} ${stage} ${ev.name}${tile}${status}${dur}${trace}${msg}`);

  const sym = ev.symbolicated;
  const rawStack = typeof ev.attrs?.stack === 'string' ? ev.attrs.stack : '';
  if (!options.raw && sym && (sym.status === 'ok' || sym.status === 'partial')) {
    if (sym.topFile) {
      lines.push(`  at ${sym.topFile}:${sym.topLine}:${sym.topCol}${sym.topFunction ? ` (${sym.topFunction})` : ''}`);
    }
    if (Array.isArray(sym.sourceContext) && sym.sourceContext.length > 0) {
      for (const ctxLine of sym.sourceContext) {
        const mark = ctxLine.highlight ? '>' : ' ';
        lines.push(`  ${mark} ${String(ctxLine.line).padStart(4)} | ${ctxLine.text}`);
      }
    }
    if (sym.resolvedStack) {
      for (const stackLine of sym.resolvedStack.split(/\r?\n/).slice(0, 12)) {
        lines.push(`    ${stackLine}`);
      }
    }
  } else if (rawStack) {
    if (sym && (sym.status === 'missing_map' || sym.status === 'invalid_map')) {
      lines.push(`  [source map ${sym.status}; showing raw stack]`);
    }
    for (const stackLine of rawStack.split(/\r?\n/).slice(0, 12)) {
      lines.push(`    ${stackLine}`);
    }
  }
  return lines;
}

/** Formats a query or aggregate response into printable terminal lines. */
export function logsLinesOf(result, options = {}) {
  if (result.kind && Array.isArray(result.rows)) {
    const out = [`aggregate (${result.kind}, ${result.totalEvents ?? 0} events):`];
    for (const row of result.rows) out.push(`  ${JSON.stringify(row)}`);
    return out;
  }
  const events = Array.isArray(result.events) ? result.events : [];
  if (events.length === 0) return ['No telemetry events matched the filter.'];
  const out = [`Showing ${events.length} of ${result.total ?? events.length} events:`];
  for (const ev of events) {
    out.push(...formatLogEventLines(ev, options));
  }
  return out;
}

/** Queries or tails project telemetry via `/__mosetta__/telemetry/{query,aggregate,tail}`. */
export async function runLogs(root, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const siteOrigin = resolveLogsSiteOrigin(root, options);
  const token = await resolveAuthToken(root, options, siteOrigin);
  const url = buildTelemetryUrl(siteOrigin, options);
  const headers = { accept: options.tail ? 'text/event-stream' : 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetchImpl(url.toString(), { headers, signal: options.signal });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const code = body?.error?.code ?? `HTTP_${res.status}`;
    const message = body?.error?.message ?? res.statusText;
    if (res.status === 401 || res.status === 403) {
      throw new Error(`logs: access denied (${res.status} ${code}) — run "mosetta login" with an owner/editor account for ${siteOrigin}`);
    }
    if (res.status === 503) {
      throw new Error(`logs: telemetry is not enabled or unavailable on ${siteOrigin} (${code})`);
    }
    throw new Error(`logs: query failed (${res.status} ${code}): ${message}`);
  }

  if (options.tail) {
    if (!res.body) throw new Error('logs: tail stream returned an empty body');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const onEvent = options.onEvent ?? ((ev) => {
      for (const line of formatLogEventLines(ev, options)) console.log(line);
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        try {
          const parsed = JSON.parse(dataLine.slice(5).trim());
          const batch = Array.isArray(parsed) ? parsed : [parsed];
          for (const ev of batch) onEvent(ev);
        } catch {
          // safe: ignore keepalive or non-JSON SSE frames
        }
      }
    }
    return { tailed: true, siteOrigin };
  }

  return await res.json();
}
