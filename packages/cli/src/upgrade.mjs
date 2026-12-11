/**
 * @doc mosetta upgrade
 *
 * `mosetta upgrade <plan|apply|batches|rollback> --palette <pkg> [--version <X.Y.Z>]
 * [--site <name>] [--target <name>] [--publish] [--include-yellow] [--batch <id>] [--apply]
 * [--force] [--json]`
 * — inspect, apply, and roll back mass tile palette version upgrades across pages and prefabs.
 */

import { callMcpTool, installationOf, publishTargetOf, tokenFor } from './login.mjs';
import { apiOfCabinet } from './mcp.mjs';

const LIGHT_ICON = { green: '🟢', yellow: '🟡', red: '🔴' };

async function resolveUpgradeConnection(root, { site, target = 'default', cabinet, api, env = process.env, fetchImpl = fetch, dir } = {}) {
  const fromConfig = (() => {
    try {
      return publishTargetOf(root, target, { cabinet, api, env });
    } catch {
      return { cabinet: null, api: null, site: null, project: null };
    }
  })();
  const resolvedSite = site ?? fromConfig.project ?? fromConfig.site;
  if (!resolvedSite) {
    throw new Error('upgrade: pass --site <name> (or set "project" in .mosetta/publish.json)');
  }
  const resolvedCabinet = cabinet ?? fromConfig.cabinet ?? (await installationOf(env.MOSETTA_CABINET ?? 'https://mosetta.org', { env, fetchImpl })).cabinet;
  const resolvedApi = api ?? fromConfig.api ?? await apiOfCabinet(resolvedCabinet, { fetchImpl });
  const apiOrigin = new URL(resolvedApi).origin;
  const held = await tokenFor(resolvedCabinet, { env, fetchImpl, destination: apiOrigin, ...(dir ? { dir } : {}) });
  if (!held) {
    throw new Error(`upgrade: not signed in to ${resolvedCabinet} — run "mosetta login"`);
  }
  return { site: resolvedSite, api: resolvedApi, token: held.token };
}

export function parseUpgradeArgs(argv) {
  const action = argv[0];
  if (!['plan', 'apply', 'batches', 'rollback'].includes(action)) {
    throw new Error('usage: mosetta upgrade <plan|apply|batches|rollback> [--palette <pkg>] [--version <ver>] [--site <name>] [--publish] [--include-yellow] [--batch <id>] [--apply] [--force] [--json]');
  }
  const rest = argv.slice(1);
  const opt = (name, fallback = null) => {
    const idx = rest.indexOf(name);
    if (idx < 0) return fallback;
    const val = rest[idx + 1];
    if (!val || val.startsWith('-')) throw new Error(`upgrade: ${name} requires a value`);
    return val;
  };
  const flag = (name) => rest.includes(name);
  return {
    action,
    palette: opt('--palette'),
    version: opt('--version'),
    batchId: opt('--batch'),
    site: opt('--site'),
    target: opt('--target', 'default'),
    cabinet: opt('--cabinet'),
    api: opt('--api'),
    publish: flag('--publish'),
    includeYellow: flag('--include-yellow'),
    apply: flag('--apply'),
    force: flag('--force'),
    json: flag('--json'),
  };
}

export function formatUpgradeSummary(action, result) {
  if (action === 'plan' && result?.plan) {
    const { plan } = result;
    const lines = [
      `Upgrade plan for ${plan.palette}@${plan.toVersion}: 🟢 ${plan.summary.green} compatible, 🟡 ${plan.summary.yellow} migrated/review, 🔴 ${plan.summary.red} blocked (${plan.summary.totalEntities} entities, ${plan.summary.totalNodes} blocks)`,
    ];
    for (const entity of plan.entities) {
      const icon = LIGHT_ICON[entity.light] ?? '•';
      lines.push(`  ${icon} ${entity.kind}/${entity.name} (${entity.nodes.length} block(s))${entity.reason ? ` — ${entity.reason}` : ''}`);
    }
    return lines;
  }
  if (action === 'apply' && result?.batch) {
    const { batch } = result;
    return [
      `Upgrade batch ${batch.batchId} (${batch.palette}@${batch.toVersion}, mode=${batch.mode}): ${batch.summary.applied} applied, ${batch.summary.skipped} skipped, ${batch.summary.failed} failed`,
    ];
  }
  if (action === 'batches' && Array.isArray(result?.batches)) {
    if (!result.batches.length) return ['No upgrade batches recorded yet.'];
    return result.batches.map((b) => `  ${b.batchId}  ${b.palette}@${b.toVersion}  mode=${b.mode}  applied=${b.summary.applied}${b.rolledBackAtMs ? '  [rolled back]' : ''}`);
  }
  if (action === 'rollback' && result?.plan) {
    const { plan } = result;
    const header = result.dryRun
      ? `Rollback dry-run for ${plan.batchId} (${plan.palette}@${plan.toVersion}): ${plan.readyCount} ready, ${plan.modifiedCount} modified since upgrade (pass --apply to execute)`
      : `Rollback executed for ${plan.batchId}: ${result.restored?.length ?? 0} restored, ${result.skipped?.length ?? 0} skipped, ${result.failed?.length ?? 0} failed`;
    return [header, ...plan.entities.map((e) => `  - ${e.kind}/${e.name}: ${e.status} (${e.reason})`)];
  }
  return [JSON.stringify(result)];
}

/**
 * @param {string} root
 * @param {Record<string, any>} parsed
 * @param {Record<string, any>} [options]
 */
export async function runUpgradeCommand(root, parsed, { env = process.env, fetchImpl = fetch, dir, callTool = callMcpTool, token = null } = {}) {
  const conn = token && parsed.site && parsed.api
    ? { site: parsed.site, api: parsed.api, token }
    : await resolveUpgradeConnection(root, {
      site: parsed.site,
      target: parsed.target,
      cabinet: parsed.cabinet,
      api: parsed.api,
      env,
      fetchImpl,
      dir,
    });
  const mcpOpts = { api: conn.api, token: conn.token, fetchImpl };

  if (parsed.action === 'plan') {
    if (!parsed.palette) throw new Error('upgrade plan: --palette <pkg> is required');
    return callTool('plan_upgrade', {
      site: conn.site,
      palette: parsed.palette,
      ...(parsed.version ? { toVersion: parsed.version } : {}),
    }, mcpOpts);
  }
  if (parsed.action === 'apply') {
    if (!parsed.palette) throw new Error('upgrade apply: --palette <pkg> is required');
    return callTool('apply_upgrade', {
      site: conn.site,
      palette: parsed.palette,
      ...(parsed.version ? { toVersion: parsed.version } : {}),
      ...(parsed.includeYellow ? { includeYellow: true } : {}),
      ...(parsed.publish ? { publish: true } : {}),
    }, mcpOpts);
  }
  if (parsed.action === 'batches') {
    return callTool('list_upgrade_batches', {
      site: conn.site,
      ...(parsed.palette ? { palette: parsed.palette } : {}),
    }, mcpOpts);
  }
  if (!parsed.batchId) throw new Error('upgrade rollback: --batch <batchId> is required');
  return callTool('rollback_upgrade', {
    site: conn.site,
    batchId: parsed.batchId,
    dryRun: !parsed.apply,
    ...(parsed.force ? { force: true } : {}),
  }, mcpOpts);
}
