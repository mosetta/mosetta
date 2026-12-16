/**
 * Operator garbage-collection CLI (`mosetta operator gc`).
 * Defaults strictly to `--dry-run` (zero writes/deletes); pass `--apply` to execute sweeps.
 */

import { apiOfCabinet } from './mcp.mjs';
import { publishTargetOf, tokenFor } from './login.mjs';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function parseOperatorArgs(argv) {
  const args = argv.slice(1);
  const subcommand = args[0];
  if (subcommand !== 'gc') {
    throw new Error('usage: mosetta operator gc [--dry-run | --apply] [--project <subdomain>] [--keep-revisions <n>] [--grace-hours <n>] [--api <origin>] [--cabinet <origin>] [--target <name>] [--json]');
  }
  let apply = false;
  let dryRunExplicit = false;
  let project = null;
  let keepRevisions = null;
  let graceWindowHours = null;
  let api = null;
  let cabinet = null;
  let target = null;
  let json = false;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') dryRunExplicit = true;
    else if (arg === '--json') json = true;
    else if (arg === '--project' || arg === '--site') project = args[++i] ?? null;
    else if (arg === '--keep-revisions') keepRevisions = Number(args[++i]);
    else if (arg === '--grace-hours') graceWindowHours = Number(args[++i]);
    else if (arg === '--api') api = args[++i] ?? null;
    else if (arg === '--cabinet') cabinet = args[++i] ?? null;
    else if (arg === '--target') target = args[++i] ?? null;
    else throw new Error(`operator gc: unknown argument "${arg}"`);
  }

  if (apply && dryRunExplicit) {
    throw new Error('operator gc: cannot combine --apply and --dry-run');
  }
  if (keepRevisions !== null && (!Number.isInteger(keepRevisions) || keepRevisions < 1 || keepRevisions > 100)) {
    throw new Error('operator gc: --keep-revisions must be an integer between 1 and 100');
  }
  if (graceWindowHours !== null && (!Number.isInteger(graceWindowHours) || graceWindowHours < 0 || graceWindowHours > 2160)) {
    throw new Error('operator gc: --grace-hours must be an integer between 0 and 2160');
  }

  return {
    subcommand,
    apply,
    dryRun: !apply,
    project,
    keepRevisions,
    graceWindowHours,
    api,
    cabinet,
    target,
    json,
  };
}

export async function runOperatorGcCommand(root, parsed, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  let apiOrigin = parsed.api ?? (parsed.cabinet ? apiOfCabinet(parsed.cabinet) : null);
  let cabinetOrigin = parsed.cabinet;

  if (!apiOrigin) {
    const targetConfig = publishTargetOf(root, parsed.target ?? undefined);
    apiOrigin = targetConfig?.api ?? (targetConfig?.cabinet ? apiOfCabinet(targetConfig.cabinet) : null);
    cabinetOrigin = cabinetOrigin ?? targetConfig?.cabinet ?? null;
  }
  if (!apiOrigin) {
    throw new Error('operator gc: pass --api <origin> or --cabinet <origin>, or link a target with `mosetta link`');
  }

  let token = env.MOSETTA_OPERATOR_TOKEN || env.MOSETTA_API_TOKEN || null;
  if (!token && cabinetOrigin) {
    const resolved = await tokenFor(cabinetOrigin, { fetchImpl, destination: apiOrigin });
    token = typeof resolved === 'string' ? resolved : (resolved?.token ?? null);
  }
  if (!token) {
    throw new Error('operator gc: operator authentication required (set MOSETTA_OPERATOR_TOKEN / MOSETTA_API_TOKEN or run `mosetta login`)');
  }

  const endpoint = `${apiOrigin.replace(/\/+$/, '')}/v1/operator/gc`;
  const body = {
    dryRun: parsed.dryRun,
    apply: parsed.apply,
    ...(parsed.project ? { project: parsed.project } : {}),
    ...(parsed.keepRevisions !== null ? { keepRevisions: parsed.keepRevisions } : {}),
    ...(parsed.graceWindowHours !== null ? { graceWindowHours: parsed.graceWindowHours } : {}),
  };

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = data?.error?.message ?? data?.message ?? text.slice(0, 200) ?? `HTTP ${res.status}`;
    throw new Error(`operator gc failed (${res.status}): ${msg}`);
  }
  return data;
}

export function formatOperatorGcLines(result) {
  const mode = result.applied ? 'APPLIED' : 'DRY-RUN (no writes or deletes)';
  const s = result.summary;
  const lines = [
    `GC ${mode} — ${s.projectsScanned} project(s) scanned (keepRevisions=${result.policy.keepRevisions}, grace=${Math.round(result.policy.graceWindowMs / 3_600_000)}h)`,
    `  Planned sweep: ${s.totalDeleteObjects} object(s) (${formatBytes(s.totalDeleteBytes)}), ${s.totalDeleteSqlRows} SQL row(s)`,
    ...(Number.isInteger(s.incompleteBindings) ? [`  Incomplete bindings: ${s.incompleteBindings}`] : []),
    `  Protected: ${s.protectedByActiveIo} project(s) with active I/O, ${s.protectedByGraceWindow} object(s) within grace window`,
  ];
  if (result.applied) {
    lines.push(`  Deleted: ${s.deletedObjects} object(s) (${formatBytes(s.deletedBytes)}), ${s.deletedSqlRows} SQL row(s)`);
  }
  const cats = s.byCategory ?? {};
  for (const [name, stat] of Object.entries(cats)) {
    if (stat && (stat.objects > 0 || stat.bytes > 0)) {
      lines.push(`    - ${name}: ${stat.objects} object(s), ${formatBytes(stat.bytes)}`);
    }
  }
  return lines;
}
