import { DockerLab } from '../lib/dockerHarness.mjs';
import { MetricsCollector } from '../lib/metrics.mjs';
import { loadWorkspaceDbModules } from '../lib/workspaceLoader.mjs';

/**
 * Scenario 5 (Isolated Docker): 2-shard SQLD_SHARDS mode (`HranaShardRouter` + 2 live `sqld` containers).
 * Verifies deterministic routing, physical data isolation across shards, shard-1 survival when shard-0
 * goes down, and shard-0 recovery upon restart.
 */
export async function runScenario5TwoShardSqld({ projectCount = 12 } = {}) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const lab = new DockerLab('s5-shards');
  const { HranaNamespacePool, HranaPipelineClient, HranaShardRouter } = await loadWorkspaceDbModules();

  const metricsProvision = new MetricsCollector('docker.s5_shard_provision');
  const metricsNormalRw = new MetricsCollector('docker.s5_normal_rw');
  const metricsSurvivorRw = new MetricsCollector('docker.s5_shard1_survival_while_shard0_down');
  const metricsDownShardProbe = new MetricsCollector('docker.s5_shard0_down_probe');
  const metricsRecoveryRw = new MetricsCollector('docker.s5_shard0_recovery_rw');
  const findings = [];
  let distribution = null;
  let isolationCheck = null;
  let scenarioError = null;

  try {
    await lab.init();
    const shard0 = await lab.startSqldNode({ name: 'sqld-shard-0', role: 'primary', maxActiveNamespaces: 64 });
    const shard1 = await lab.startSqldNode({ name: 'sqld-shard-1', role: 'primary', maxActiveNamespaces: 64 });

    const sqlShardsJson = JSON.stringify([
      {
        id: 'shard-0',
        url: shard0.httpUrl,
        namespaceUrl: shard0.namespaceUrl,
        namespaceMode: 'path',
        adminUrl: shard0.adminUrl,
      },
      {
        id: 'shard-1',
        url: shard1.httpUrl,
        namespaceUrl: shard1.namespaceUrl,
        namespaceMode: 'path',
        adminUrl: shard1.adminUrl,
      },
    ]);

    const router = HranaShardRouter.parse(sqlShardsJson);
    if (!router || router.shards.length !== 2) {
      throw new Error('HranaShardRouter.parse failed to parse 2-shard SQLD_SHARDS JSON');
    }

    const pool = new HranaNamespacePool({
      shardRouter: router,
      namespaceMode: 'path',
    });

    const projectIds = Array.from({ length: projectCount }, (_, i) => `shard-proj-${String(i + 1).padStart(2, '0')}`);
    const byShard = { 'shard-0': [], 'shard-1': [] };
    for (const pid of projectIds) {
      const targetShard = router.shardFor(pid);
      byShard[targetShard.id].push(pid);
    }
    distribution = {
      shard0Count: byShard['shard-0'].length,
      shard1Count: byShard['shard-1'].length,
      shard0Projects: byShard['shard-0'],
      shard1Projects: byShard['shard-1'],
    };
    if (byShard['shard-0'].length === 0 || byShard['shard-1'].length === 0) {
      findings.push(`Uneven shard distribution: ${JSON.stringify(distribution)}`);
    }

    // 1. Provision & seed all projects across both shards
    for (const pid of projectIds) {
      const pStart = performance.now();
      await pool.provision(pid);
      metricsProvision.record({ durationMs: performance.now() - pStart, status: 200 });

      const wStart = performance.now();
      const db = pool.sqlFor(pid);
      await db.batch([
        db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
        db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('owner', `${pid}@${router.shardFor(pid).id}`),
      ]);
      const readBack = await db.prepare('SELECT v FROM kv WHERE k = ?').bind('owner').all();
      const ok = readBack.results?.[0]?.v === `${pid}@${router.shardFor(pid).id}`;
      metricsNormalRw.record({
        durationMs: performance.now() - wStart,
        status: ok ? 200 : 500,
        errorText: ok ? '' : `Unexpected readBack for ${pid}`,
      });
    }

    // 2. Verify strict physical isolation: a shard-0 project must NOT exist on shard-1 and vice versa
    const s0Sample = byShard['shard-0'][0];
    const s1Sample = byShard['shard-1'][0];
    const checkMissingOnWrongShard = async (wrongShardNode, pid) => {
      const ns = pool.namespaceFor(pid);
      const client = new HranaPipelineClient({
        url: wrongShardNode.namespaceUrl,
        namespace: ns,
        namespaceMode: 'path',
      });
      try {
        await client.executeOne('SELECT 1', []);
        return { isolated: false, detail: `Namespace ${ns} unexpectedly resolved on wrong shard ${wrongShardNode.name}` };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isNotFound = /404|doesn't exist|not found/i.test(msg);
        return { isolated: isNotFound, detail: msg.slice(0, 160) };
      }
    };

    const iso0 = await checkMissingOnWrongShard(shard1, s0Sample);
    const iso1 = await checkMissingOnWrongShard(shard0, s1Sample);
    isolationCheck = { shard0ProjectAbsentOnShard1: iso0, shard1ProjectAbsentOnShard0: iso1 };
    if (!iso0.isolated || !iso1.isolated) {
      findings.push(`Shard isolation breach: ${JSON.stringify(isolationCheck)}`);
    }

    // 3. Chaos step: stop shard-0 (`sqld-shard-0`), verify shard-1 survives 100% and shard-0 fails cleanly
    await lab.stopContainer(shard0.containerName);

    for (const pid of byShard['shard-1']) {
      const start = performance.now();
      try {
        const db = pool.sqlFor(pid);
        await db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('during_outage', 'alive').run();
        const check = await db.prepare('SELECT v FROM kv WHERE k = ?').bind('during_outage').all();
        const ok = check.results?.[0]?.v === 'alive';
        metricsSurvivorRw.record({
          durationMs: performance.now() - start,
          status: ok ? 200 : 500,
          errorText: ok ? '' : `Shard-1 survivor ${pid} did not read back write`,
        });
      } catch (error) {
        metricsSurvivorRw.record({
          durationMs: performance.now() - start,
          status: 500,
          errorText: error instanceof Error ? error.message : String(error),
        });
      }
    }

    for (const pid of byShard['shard-0'].slice(0, 3)) {
      const start = performance.now();
      try {
        await pool.sqlFor(pid).prepare('SELECT v FROM kv WHERE k = ?').bind('owner').all();
        metricsDownShardProbe.record({
          durationMs: performance.now() - start,
          status: 200,
          errorText: `Stopped shard-0 unexpectedly answered for ${pid}`,
        });
        findings.push(`Stopped shard-0 unexpectedly answered for ${pid}`);
      } catch (error) {
        metricsDownShardProbe.record({
          durationMs: performance.now() - start,
          status: 503,
          errorText: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 4. Restart shard-0 and verify full recovery with data intact
    await lab.startContainer(shard0.containerName, `${shard0.httpUrl}/health`);
    for (const pid of byShard['shard-0']) {
      const start = performance.now();
      try {
        const db = pool.sqlFor(pid);
        const before = await db.prepare('SELECT v FROM kv WHERE k = ?').bind('owner').all();
        await db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('recovered', 'yes').run();
        const ok = before.results?.[0]?.v === `${pid}@shard-0`;
        metricsRecoveryRw.record({
          durationMs: performance.now() - start,
          status: ok ? 200 : 500,
          errorText: ok ? '' : `Data lost after shard-0 restart for ${pid}`,
        });
      } catch (error) {
        metricsRecoveryRw.record({
          durationMs: performance.now() - start,
          status: 500,
          errorText: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error) {
    scenarioError = error instanceof Error ? error.message : String(error);
  } finally {
    await lab.teardown();
  }

  const summaries = [
    metricsProvision.summarize(),
    metricsNormalRw.summarize(),
    metricsSurvivorRw.summarize(),
    metricsDownShardProbe.summarize(),
    metricsRecoveryRw.summarize(),
  ];

  const survivorSummary = summaries[2];
  const recoverySummary = summaries[4];
  if (survivorSummary.total > 0 && survivorSummary.counts['2xx'] !== survivorSummary.total) {
    findings.push(`Shard-1 survival failed during shard-0 outage: ${survivorSummary.counts['2xx']}/${survivorSummary.total} OK`);
  }
  if (recoverySummary.total > 0 && recoverySummary.counts['2xx'] !== recoverySummary.total) {
    findings.push(`Shard-0 recovery failed after restart: ${recoverySummary.counts['2xx']}/${recoverySummary.total} OK`);
  }

  return {
    scenario: 'scenario-5-two-shard-sqld',
    target: 'docker',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { projectCount },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    distribution,
    isolationCheck,
    metrics: summaries,
    findings,
  };
}
