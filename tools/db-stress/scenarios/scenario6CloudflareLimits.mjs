import { MetricsCollector } from '../lib/metrics.mjs';
import { CleanupTracker, StageClient, uniqueStressSubdomain } from '../lib/stageClient.mjs';

function findHeadingReference(blocksResponse) {
  const list = blocksResponse?.blocks ?? blocksResponse?.items ?? [];
  const heading = list.find(
    (b) => b?.name === 'heading' || (typeof b?.reference === 'string' && /\/heading(?:\/component)?$/.test(b.reference)),
  );
  if (!heading?.reference) throw new Error('list_blocks did not return heading block');
  return heading.reference;
}

/**
 * Scenario 6 (stage-cf): Cloudflare D1 & Durable Objects limit probes.
 * Tests hot-project DO/D1 mixed read+write burst, escalating payload size & block-count ramps
 * to locate D1 SQL/parameter/payload thresholds, and verifies zero quota/DO leaks after cleanup.
 */
export async function runScenario6CloudflareLimits({
  targetConfig,
  e2eSecret,
  concurrency = 25,
  fetchImpl = globalThis.fetch,
}) {
  if (targetConfig.id !== 'stage-cf') {
    throw new Error(`Scenario 6 targets stage-cf only (received "${targetConfig.id}")`);
  }

  const client = new StageClient({ targetConfig, e2eSecret, fetchImpl });
  const cleanup = new CleanupTracker();
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const metricsHotReads = new MetricsCollector('cf.hot_project_reads');
  const metricsHotWrites = new MetricsCollector('cf.hot_project_writes');
  const metricsPayloadRamp = new MetricsCollector('cf.payload_size_ramp');
  const metricsBlockRamp = new MetricsCollector('cf.block_count_ramp');

  const payloadThresholds = [];
  const blockThresholds = [];
  const findings = [];
  let quotaBefore = null;
  let quotaAfter = null;
  let retiredCheck = null;
  let cleanupResults = [];
  let scenarioError = null;

  try {
    await client.signIn();
    await client.cleanupStaleStressSites('stress-');
    const acctBefore = await client.myAccount();
    quotaBefore = { owned: acctBefore.owned, limit: acctBefore.limit };
    if (acctBefore.owned >= acctBefore.limit) {
      throw new Error(`Test owner quota full before Scenario 6 (${acctBefore.owned}/${acctBefore.limit})`);
    }

    const subdomain = uniqueStressSubdomain('s6');
    const site = await client.createSite(subdomain, { cleanupTracker: cleanup });
    const tokenLabel = `db-stress-s6-${subdomain}`;
    const accessToken = await client.mintProgramToken({ subdomain, label: tokenLabel, cleanupTracker: cleanup });
    const mcp = client.createMcpCaller(accessToken);
    const initRes = await mcp.initialize();
    if (initRes.isError) throw new Error(`MCP initialize failed: ${initRes.errorText}`);

    const blocksRes = await mcp.callTool('list_blocks', { site: subdomain });
    if (blocksRes.isError) throw new Error(`list_blocks failed: ${blocksRes.errorText}`);
    const headingRef = findHeadingReference(blocksRes.parsed);

    // 6a: Hot-project mixed burst (concurrent SSR reads + concurrent distinct page writes against same DO/D1)
    const readCount = Math.min(40, Math.max(20, concurrency));
    const writeCount = Math.min(20, Math.max(10, Math.floor(concurrency * 0.8)));

    await Promise.all([
      ...Array.from({ length: readCount }, (_, idx) => (async () => {
        const res = await client.request(`${site.origin}/?_cfhot=${idx}`, { useJar: false });
        metricsHotReads.record({
          durationMs: res.durationMs,
          status: res.status,
          errorText: res.ok ? '' : (res.networkError || `HTTP ${res.status}`),
          cfRay: res.cfRay,
          serverTiming: res.serverTiming,
        });
      })()),
      ...Array.from({ length: writeCount }, (_, idx) => (async () => {
        const res = await mcp.callTool('create_page', {
          site: subdomain,
          scopeId: 'common',
          name: `cfHot${idx}`,
          pattern: `/cf-hot-${idx}`,
          meta: { title: `CF Hot ${idx}`, description: 'PM-0096 Scenario 6' },
          children: [{ id: `cfh_${idx}`, reference: headingRef, settings: { text: `CF Hot ${idx}`, level: 1 }, children: [] }],
        });
        metricsHotWrites.record({
          durationMs: res.durationMs,
          status: res.status,
          logicalConflict: res.logicalConflict,
          errorText: res.errorText,
          cfRay: res.cfRay,
          serverTiming: res.serverTiming,
        });
      })()),
    ]);

    // 6b: Payload size ramp (4 KB -> 4096 KB) to detect D1/Worker payload ceilings
    const payloadSizesKb = [4, 32, 128, 512, 1024, 2048, 4096];
    for (const sizeKb of payloadSizesKb) {
      const filler = 'A'.repeat(sizeKb * 1024);
      const res = await mcp.callTool('create_page', {
        site: subdomain,
        scopeId: 'common',
        name: `cfSize${sizeKb}k`,
        pattern: `/cf-size-${sizeKb}k`,
        meta: { title: `CF Size ${sizeKb}KB`, description: 'Payload ramp probe' },
        children: [{ id: `sz_${sizeKb}`, reference: headingRef, settings: { text: filler, level: 1 }, children: [] }],
      }, { timeoutMs: 45_000 });

      metricsPayloadRamp.record({
        durationMs: res.durationMs,
        status: res.status,
        errorText: res.errorText,
        cfRay: res.cfRay,
      });
      payloadThresholds.push({
        sizeKb,
        status: res.status,
        ok: !res.isError && res.status >= 200 && res.status < 300,
        durationMs: Math.round(res.durationMs),
        error: res.isError ? res.errorText.slice(0, 180) : null,
      });
    }

    // 6c: Block-count ramp (5 -> 300 blocks in one page) to probe D1 SQL/parameter/expression limits
    const blockCounts = [5, 25, 75, 150, 300];
    for (const count of blockCounts) {
      const children = Array.from({ length: count }, (_, idx) => ({
        id: `blk_${count}_${idx}`,
        reference: headingRef,
        settings: { text: `Block ${idx + 1} of ${count}`, level: 2 },
        children: [],
      }));
      const res = await mcp.callTool('create_page', {
        site: subdomain,
        scopeId: 'common',
        name: `cfBlocks${count}`,
        pattern: `/cf-blocks-${count}`,
        meta: { title: `CF Blocks ${count}`, description: 'Block count ramp probe' },
        children,
      }, { timeoutMs: 45_000 });

      metricsBlockRamp.record({
        durationMs: res.durationMs,
        status: res.status,
        errorText: res.errorText,
        cfRay: res.cfRay,
      });
      blockThresholds.push({
        blockCount: count,
        status: res.status,
        ok: !res.isError && res.status >= 200 && res.status < 300,
        durationMs: Math.round(res.durationMs),
        error: res.isError ? res.errorText.slice(0, 180) : null,
      });
    }

    // Verify clean teardown and 404 convergence
    cleanupResults = await cleanup.runAll();
    retiredCheck = await client.waitForSiteRetired(site.origin, { timeoutMs: 20_000 });
  } catch (error) {
    scenarioError = client.redact(error instanceof Error ? error.message : String(error));
  } finally {
    if (cleanup.tasks.length > 0) {
      cleanupResults = [...cleanupResults, ...(await cleanup.runAll())];
    }
    try {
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

  const summaries = [
    metricsHotReads.summarize(),
    metricsHotWrites.summarize(),
    metricsPayloadRamp.summarize(),
    metricsBlockRamp.summarize(),
  ];

  const firstFailedPayload = payloadThresholds.find((p) => !p.ok);
  if (firstFailedPayload) {
    findings.push(`Payload threshold reached at ${firstFailedPayload.sizeKb} KB (HTTP ${firstFailedPayload.status}: ${firstFailedPayload.error ?? 'rejected'})`);
  }
  const firstFailedBlocks = blockThresholds.find((b) => !b.ok);
  if (firstFailedBlocks) {
    findings.push(`Block count threshold reached at ${firstFailedBlocks.blockCount} blocks (HTTP ${firstFailedBlocks.status}: ${firstFailedBlocks.error ?? 'rejected'})`);
  }
  for (const s of [summaries[0], summaries[1]]) {
    const errs = s.counts['5xx'] + s.counts.network + s.counts['429'];
    if (errs > 0) {
      findings.push(`${s.name}: ${errs}/${s.total} errors/throttles (${JSON.stringify(s.flagCounts)})`);
    }
  }
  if (quotaBefore && quotaAfter && typeof quotaAfter.owned === 'number' && quotaAfter.owned !== quotaBefore.owned) {
    findings.push(`Quota leak after CF cleanup: before=${quotaBefore.owned}, after=${quotaAfter.owned}`);
  }
  if (retiredCheck && !retiredCheck.retired) {
    findings.push(`Retired CF site still responded HTTP ${retiredCheck.status}`);
  }

  return {
    scenario: 'scenario-6-cloudflare-limits',
    target: targetConfig.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { concurrency },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    quotaBefore,
    quotaAfter,
    retiredCheck,
    cleanup: cleanupResults,
    payloadThresholds,
    blockThresholds,
    metrics: summaries,
    findings,
  };
}
