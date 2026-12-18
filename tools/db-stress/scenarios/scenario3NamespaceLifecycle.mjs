import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DockerLab, inspectSqldContainer } from '../lib/dockerHarness.mjs';
import { MetricsCollector } from '../lib/metrics.mjs';
import { CleanupTracker, StageClient, uniqueStressSubdomain } from '../lib/stageClient.mjs';
import { loadWorkspaceDbModules } from '../lib/workspaceLoader.mjs';

const execFileAsync = promisify(execFile);

async function runReadOnlySsh(host, command) {
  try {
    const { stdout } = await execFileAsync(
      'ssh',
      ['-o', 'ConnectTimeout=5', '-o', 'BatchMode=yes', host, command],
      { timeout: 15_000 },
    );
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function snapshotLiveVpsSqld(sinceIso) {
  const cmdPrimary = [
    'FD=$(docker exec vps-sqld-1 sh -c "ls /proc/1/fd 2>/dev/null | wc -l")',
    'RSS=$(docker exec vps-sqld-1 sh -c "awk \'/VmRSS:/ {print \\$2}\' /proc/1/status 2>/dev/null")',
    'NS=$(docker exec vps-sqld-1 sh -c "ls -1 /var/lib/sqld/mosetta.sqld/dbs 2>/dev/null | wc -l")',
    `LOGS=$(docker logs --since ${sinceIso} vps-sqld-1 2>&1 || true)`,
    'C13=$(printf "%s" "$LOGS" | grep -Eic "code: 13|logger closed" || true)',
    'DEAL=$(printf "%s" "$LOGS" | grep -ic "deallocated" || true)',
    'echo "fd=$FD rss_kb=$RSS ns_dirs=$NS code13=$C13 deallocated=$DEAL"',
  ].join('; ');

  const cmdReplica = [
    'FD=$(docker exec mosetta-worker-sqld-replica-1 sh -c "ls /proc/1/fd 2>/dev/null | wc -l")',
    'RSS=$(docker exec mosetta-worker-sqld-replica-1 sh -c "awk \'/VmRSS:/ {print \\$2}\' /proc/1/status 2>/dev/null")',
    'NS=$(docker exec mosetta-worker-sqld-replica-1 sh -c "ls -1 /var/lib/sqld/replica.sqld/dbs 2>/dev/null | wc -l")',
    `LOGS=$(docker logs --since ${sinceIso} mosetta-worker-sqld-replica-1 2>&1 || true)`,
    'LCL=$(printf "%s" "$LOGS" | grep -ic "logger closed" || true)',
    'DEAL=$(printf "%s" "$LOGS" | grep -ic "deallocated" || true)',
    'echo "fd=$FD rss_kb=$RSS ns_dirs=$NS logger_closed=$LCL deallocated=$DEAL"',
  ].join('; ');

  const [primary, replica] = await Promise.all([
    runReadOnlySsh('vps10gb', cmdPrimary),
    runReadOnlySsh('vps4gb', cmdReplica),
  ]);
  return { primary, replica };
}

/**
 * Scenario 3a (Isolated Docker): sqld primary + sqld-replica lifecycle and threshold test
 * above SQLD_REPLICA_MAX_ACTIVE_NAMESPACES, checking FD, RSS, gRPC Code 13 absence,
 * and HranaNamespacePool delete+recreate behavior.
 */
export async function runScenario3Docker({
  primaryMaxNamespaces = 64,
  replicaMaxNamespaces = 16,
  totalNamespaces = 28,
} = {}) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const lab = new DockerLab('s3-ns');
  const { HranaNamespacePool } = await loadWorkspaceDbModules();

  const metricsProvision = new MetricsCollector('docker.s3_provision');
  const metricsPrimaryWrite = new MetricsCollector('docker.s3_primary_write');
  const metricsReplicaRead = new MetricsCollector('docker.s3_replica_read_over_cap');
  const metricsDelete = new MetricsCollector('docker.s3_delete_namespace');
  const findings = [];
  let snapshots = {};
  let poolRecreateResult = null;
  let scenarioError = null;

  try {
    await lab.init();
    const primary = await lab.startSqldNode({
      name: 'sqld-primary',
      role: 'primary',
      maxActiveNamespaces: primaryMaxNamespaces,
    });
    const replica = await lab.startSqldNode({
      name: 'sqld-replica',
      role: 'replica',
      maxActiveNamespaces: replicaMaxNamespaces,
      primaryGrpcTarget: primary.grpcInternalUrl,
    });
    await sleep(1_500);

    snapshots.baseline = {
      primary: await inspectSqldContainer(primary.containerName),
      replica: await inspectSqldContainer(replica.containerName),
    };

    const primaryPool = new HranaNamespacePool({
      baseUrl: primary.httpUrl,
      namespaceBaseUrl: primary.namespaceUrl,
      namespaceMode: 'path',
      adminUrl: primary.adminUrl,
    });
    const replicaPool = new HranaNamespacePool({
      baseUrl: replica.httpUrl,
      namespaceBaseUrl: replica.namespaceUrl,
      namespaceMode: 'path',
    });

    const projectIds = Array.from({ length: totalNamespaces }, (_, i) => `proj-ns-${String(i + 1).padStart(3, '0')}`);

    // Phase 1: Provision and seed > SQLD_REPLICA_MAX_ACTIVE_NAMESPACES namespaces
    for (const pid of projectIds) {
      const pStart = performance.now();
      try {
        await primaryPool.provision(pid);
        metricsProvision.record({ durationMs: performance.now() - pStart, status: 200 });
      } catch (error) {
        metricsProvision.record({
          durationMs: performance.now() - pStart,
          status: 500,
          errorText: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      const wStart = performance.now();
      try {
        const db = primaryPool.sqlFor(pid);
        await db.batch([
          db.prepare('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, val TEXT NOT NULL)'),
          db.prepare('INSERT INTO items (id, val) VALUES (?, ?)').bind(1, `payload-${pid}`),
        ]);
        metricsPrimaryWrite.record({ durationMs: performance.now() - wStart, status: 200 });
      } catch (error) {
        metricsPrimaryWrite.record({
          durationMs: performance.now() - wStart,
          status: 500,
          errorText: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Give WAL replication a brief moment to settle, then read ALL namespaces through replica across 3 waves
    // (totalNamespaces > replicaMaxNamespaces forces repeated eviction on replica).
    await sleep(1_500);
    for (let wave = 1; wave <= 3; wave += 1) {
      for (const pid of projectIds) {
        const rStart = performance.now();
        try {
          const db = replicaPool.sqlFor(pid);
          const res = await db.prepare('SELECT val FROM items WHERE id = ?').bind(1).all();
          const val = res.results?.[0]?.val;
          const ok = val === `payload-${pid}`;
          metricsReplicaRead.record({
            durationMs: performance.now() - rStart,
            status: ok ? 200 : 404,
            staleRead: !ok,
            errorText: ok ? '' : `Expected payload-${pid}, got ${String(val)}`,
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          metricsReplicaRead.record({
            durationMs: performance.now() - rStart,
            status: /404|doesn't exist/i.test(msg) ? 404 : 500,
            errorText: msg,
          });
        }
      }
    }

    snapshots.peakOverReplicaCap = {
      primary: await inspectSqldContainer(primary.containerName),
      replica: await inspectSqldContainer(replica.containerName),
    };

    // Phase 2: Delete half the namespaces via sqld admin API and test HranaNamespacePool stale-cache risk
    const half = Math.floor(projectIds.length / 2);
    const toDelete = projectIds.slice(0, half);
    for (const pid of toDelete) {
      const ns = primaryPool.namespaceFor(pid);
      const dStart = performance.now();
      const delRes = await fetch(`${primary.adminUrl}/v1/namespaces/${encodeURIComponent(ns)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(10_000),
      });
      const detail = await delRes.text();
      metricsDelete.record({
        durationMs: performance.now() - dStart,
        status: delRes.status,
        errorText: delRes.ok ? '' : detail.slice(0, 200),
      });
    }

    // Probe HranaNamespacePool behavior when re-using a deleted projectId without eviction (known PM-0095 risk)
    const recycledId = toDelete[0];
    try {
      const provAgain = await primaryPool.provision(recycledId);
      const rpcAfterDelete = primaryPool.sqlFor(recycledId);
      await rpcAfterDelete.prepare('SELECT 1').all();
      poolRecreateResult = {
        recycledId,
        provisionReturnedCreated: provAgain.created,
        querySucceededAfterDeleteWithoutEvict: true,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      poolRecreateResult = {
        recycledId,
        provisionReturnedCreated: false,
        querySucceededAfterDeleteWithoutEvict: false,
        error: msg.slice(0, 240),
      };
      findings.push(
        `HranaNamespacePool stale provisioned cache confirmed (PM-0095 input): after DELETE namespace "${recycledId}", provision() skipped re-create and query failed (${msg.slice(0, 120)})`,
      );
    }

    // Create 8 brand-new namespaces after deletion and verify replica still serves without Code 13 storm
    const freshIds = Array.from({ length: 8 }, (_, i) => `proj-fresh-${i + 1}`);
    for (const pid of freshIds) {
      await primaryPool.provision(pid);
      const db = primaryPool.sqlFor(pid);
      await db.batch([
        db.prepare('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, val TEXT NOT NULL)'),
        db.prepare('INSERT INTO items (id, val) VALUES (?, ?)').bind(1, `fresh-${pid}`),
      ]);
    }
    await sleep(1_500);
    for (const pid of freshIds) {
      const rStart = performance.now();
      try {
        const res = await replicaPool.sqlFor(pid).prepare('SELECT val FROM items WHERE id = ?').bind(1).all();
        const ok = res.results?.[0]?.val === `fresh-${pid}`;
        metricsReplicaRead.record({
          durationMs: performance.now() - rStart,
          status: ok ? 200 : 404,
          staleRead: !ok,
          errorText: ok ? '' : `Unexpected fresh value ${String(res.results?.[0]?.val)}`,
        });
      } catch (error) {
        metricsReplicaRead.record({
          durationMs: performance.now() - rStart,
          status: 500,
          errorText: error instanceof Error ? error.message : String(error),
        });
      }
    }

    await sleep(1_000);
    snapshots.afterChurn = {
      primary: await inspectSqldContainer(primary.containerName),
      replica: await inspectSqldContainer(replica.containerName),
    };

    const peakPrimary = snapshots.peakOverReplicaCap.primary.logCounts;
    const peakReplica = snapshots.peakOverReplicaCap.replica.logCounts;
    const pLogs = snapshots.afterChurn.primary.logCounts;
    const rLogs = snapshots.afterChurn.replica.logCounts;
    if (peakPrimary.grpcCode13 > 0 || peakPrimary.deallocated > 0 || peakReplica.loggerClosed > 0) {
      findings.push(
        `Over-cap eviction triggered primary/replica loop: primary=${JSON.stringify(peakPrimary)}, replica=${JSON.stringify(peakReplica)}`,
      );
    }
    if (pLogs.grpcCode13 > 0 || rLogs.loggerClosed > 0) {
      findings.push(`gRPC Code 13 / logger closed detected after churn: primary=${JSON.stringify(pLogs)}, replica=${JSON.stringify(rLogs)}`);
    }
    if (pLogs.failedPrecondition > 10 || rLogs.namespaceDoesntExist > 10) {
      findings.push(
        `Deleted-namespace replica retry storm detected (PM-0094/PM-0095 input): after DELETE on primary, primary logged ${pLogs.failedPrecondition} FailedPrecondition and replica logged ${rLogs.namespaceDoesntExist} NamespaceDoesntExist (CPU primary=${snapshots.afterChurn.primary.dockerCpuPerc}, replica=${snapshots.afterChurn.replica.dockerCpuPerc})`,
      );
    }
  } catch (error) {
    scenarioError = error instanceof Error ? error.message : String(error);
  } finally {
    await lab.teardown();
  }

  const summaries = [
    metricsProvision.summarize(),
    metricsPrimaryWrite.summarize(),
    metricsReplicaRead.summarize(),
    metricsDelete.summarize(),
  ];
  for (const s of summaries) {
    const errs = s.counts['5xx'] + s.counts.network;
    if (errs > 0) {
      findings.push(`${s.name}: ${errs}/${s.total} failures`);
    }
  }

  return {
    scenario: 'scenario-3-namespace-lifecycle-docker',
    target: 'docker',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { primaryMaxNamespaces, replicaMaxNamespaces, totalNamespaces },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    snapshots,
    poolRecreateResult,
    metrics: summaries,
    findings,
  };
}

/**
 * Scenario 3b (Controlled stage-vps lifecycle check): runs sequential create -> use -> retire cycles
 * respecting testowner's quota and captures read-only sqld primary/replica FD/RSS/log snapshots via SSH if available.
 */
export async function runScenario3StageVps({
  targetConfig,
  e2eSecret,
  cycles = 3,
  sshInspect = true,
  fetchImpl = globalThis.fetch,
}) {
  const totalCycles = Math.max(1, Math.min(5, Math.trunc(cycles)));
  const client = new StageClient({ targetConfig, e2eSecret, fetchImpl });
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const metricsCreate = new MetricsCollector('stage_vps.lifecycle_create');
  const metricsRetire = new MetricsCollector('stage_vps.lifecycle_retire');
  const metricsVerify404 = new MetricsCollector('stage_vps.lifecycle_404_verify');
  const findings = [];
  let vpsBefore = null;
  let vpsAfter = null;
  let quotaBefore = null;
  let quotaAfter = null;
  let scenarioError = null;

  try {
    await client.signIn();
    await client.cleanupStaleStressSites('stress-');
    const acctBefore = await client.myAccount();
    quotaBefore = { owned: acctBefore.owned, limit: acctBefore.limit };
    if (acctBefore.owned >= acctBefore.limit) {
      throw new Error(`Test owner quota full before Scenario 3b (${acctBefore.owned}/${acctBefore.limit})`);
    }

    if (sshInspect) {
      vpsBefore = await snapshotLiveVpsSqld(startedAt);
    }

    for (let i = 1; i <= totalCycles; i += 1) {
      const cycleCleanup = new CleanupTracker();
      const subdomain = uniqueStressSubdomain(`s3c${i}`);
      try {
        const cStart = performance.now();
        const site = await client.createSite(subdomain, { cleanupTracker: cycleCleanup });
        metricsCreate.record({ durationMs: performance.now() - cStart, status: 200 });

        // Exercise both project DB & registry DB on this ephemeral site
        const scopesRes = await client.request(`${site.origin}/__mosetta__/scopes`);
        if (scopesRes.status === 200) {
          const rev = JSON.parse(scopesRes.text).revision;
          await client.request(`${site.origin}/__mosetta__/scopes`, {
            method: 'POST',
            headers: { origin: site.origin, 'content-type': 'application/json' },
            body: JSON.stringify({
              revision: rev,
              change: { do: 'create', fields: { title: `Cycle ${i} Scope`, description: 'PM-0096' } },
            }),
          });
        }

        // Explicitly retire and measure retirement + 404 convergence
        const rStart = performance.now();
        await client.retireSite(site.id, subdomain);
        metricsRetire.record({ durationMs: performance.now() - rStart, status: 200 });
        cycleCleanup.tasks.length = 0; // already retired cleanly

        const vStart = performance.now();
        const retired = await client.waitForSiteRetired(site.origin, { timeoutMs: 25_000 });
        metricsVerify404.record({
          durationMs: performance.now() - vStart,
          status: retired.retired ? 200 : retired.status,
          errorText: retired.retired ? '' : `Site still returned HTTP ${retired.status} after retirement`,
        });
        if (!retired.retired) {
          findings.push(`Cycle ${i} (${subdomain}): site did not converge to 404 within 25s (last HTTP ${retired.status})`);
        }
      } finally {
        await cycleCleanup.runAll();
      }
    }

    if (sshInspect) {
      vpsAfter = await snapshotLiveVpsSqld(startedAt);
    }
  } catch (error) {
    scenarioError = client.redact(error instanceof Error ? error.message : String(error));
  } finally {
    try {
      await client.cleanupStaleStressSites('stress-');
      const acctAfter = await client.myAccount();
      quotaAfter = {
        owned: acctAfter.owned,
        limit: acctAfter.limit,
        leftoverStressSites: (acctAfter.projects ?? []).filter((p) => p.subdomain?.startsWith('stress-')).map((p) => p.subdomain),
      };
    } catch (error) {
      quotaAfter = { error: client.redact(error instanceof Error ? error.message : String(error)) };
    }
  }

  return {
    scenario: 'scenario-3-namespace-lifecycle-stage-vps',
    target: targetConfig.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { cycles: totalCycles, sshInspect },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    quotaBefore,
    quotaAfter,
    vpsDiagnostics: { before: vpsBefore, after: vpsAfter },
    metrics: [metricsCreate.summarize(), metricsRetire.summarize(), metricsVerify404.summarize()],
    findings,
  };
}
