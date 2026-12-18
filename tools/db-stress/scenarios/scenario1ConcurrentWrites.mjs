import { MetricsCollector } from '../lib/metrics.mjs';
import { CleanupTracker, StageClient, uniqueStressSubdomain } from '../lib/stageClient.mjs';

function findHeadingReference(blocksResponse) {
  const list = blocksResponse?.blocks ?? blocksResponse?.items ?? [];
  const heading = list.find(
    (b) => b?.name === 'heading' || (typeof b?.reference === 'string' && /\/heading(?:\/component)?$/.test(b.reference)),
  );
  if (!heading?.reference) {
    throw new Error('list_blocks did not return a heading block reference');
  }
  return heading.reference;
}

/**
 * Scenario 1: Concurrent write contention (SQLITE_BUSY / 409 / 5xx / D1 write-queue).
 * Runs waves of 20-50 parallel writes against both a single project DB and the shared registry DB.
 */
export async function runScenario1ConcurrentWrites({
  targetConfig,
  e2eSecret,
  concurrency = 30,
  fetchImpl = globalThis.fetch,
}) {
  const waveSize = Math.max(5, Math.min(50, Math.trunc(concurrency)));
  const client = new StageClient({ targetConfig, e2eSecret, fetchImpl });
  const cleanup = new CleanupTracker();
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const metricsDraftCas = new MetricsCollector('project.draft_cas_wave');
  const metricsProjectParallel = new MetricsCollector('project.parallel_page_writes');
  const metricsRegistryScopesCas = new MetricsCollector('registry.scopes_cas_wave');
  const metricsRegistryRolesCas = new MetricsCollector('registry.roles_cas_wave');
  const findings = [];
  let quotaBefore = null;
  let quotaAfter = null;
  let cleanupResults = [];
  let scenarioError = null;

  try {
    await client.signIn();
    await client.cleanupStaleStressSites('stress-');
    const acctBefore = await client.myAccount();
    quotaBefore = { owned: acctBefore.owned, limit: acctBefore.limit };
    if (acctBefore.owned >= acctBefore.limit) {
      throw new Error(`Test owner quota full before Scenario 1 (${acctBefore.owned}/${acctBefore.limit})`);
    }

    const subdomain = uniqueStressSubdomain('s1');
    const site = await client.createSite(subdomain, { cleanupTracker: cleanup });
    const tokenLabel = `db-stress-s1-${subdomain}`;
    const accessToken = await client.mintProgramToken({ subdomain, label: tokenLabel, cleanupTracker: cleanup });
    const mcp = client.createMcpCaller(accessToken);
    const initRes = await mcp.initialize();
    if (initRes.isError) throw new Error(`MCP initialize failed: ${initRes.errorText}`);

    const blocksRes = await mcp.callTool('list_blocks', { site: subdomain });
    if (blocksRes.isError) throw new Error(`list_blocks failed: ${blocksRes.errorText}`);
    const headingRef = findHeadingReference(blocksRes.parsed);

    // Prepare target page + draft for CAS contention wave
    const createdPage = await mcp.callTool('create_page', {
      site: subdomain,
      scopeId: 'common',
      name: 'stressCasPage',
      pattern: '/stress-cas',
      meta: { title: 'Stress CAS Page', description: 'PM-0096 Scenario 1' },
      children: [{ id: 'h1', reference: headingRef, settings: { text: 'Initial CAS', level: 1 }, children: [] }],
    });
    if (createdPage.isError || !createdPage.parsed?.draftId) {
      throw new Error(`create_page failed: ${createdPage.errorText}`);
    }
    const baseSeq = createdPage.parsed.seq ?? 1;
    const draftId = createdPage.parsed.draftId;
    const pageTarget = createdPage.parsed.target;

    // Wave 1a: Concurrent CAS edits against the exact same draft + seq
    await Promise.all(
      Array.from({ length: waveSize }, (_, idx) => (async () => {
        const res = await mcp.callTool('edit_draft', {
          site: subdomain,
          name: 'stressCasPage',
          target: pageTarget,
          draftId,
          seq: baseSeq,
          ops: [{ op: 'set', node: 'h1', path: ['text'], value: `CAS Writer ${idx}` }],
        });
        metricsDraftCas.record({
          durationMs: res.durationMs,
          status: res.status,
          logicalConflict: res.logicalConflict,
          errorText: res.errorText,
          cfRay: res.cfRay,
          serverTiming: res.serverTiming,
          node: res.node,
        });
      })()),
    );

    // Wave 1b: Concurrent independent writes (distinct pages) to the same project DB (tests SQLITE_BUSY / D1 write queue)
    const parallelWritesCount = Math.min(25, waveSize);
    await Promise.all(
      Array.from({ length: parallelWritesCount }, (_, idx) => (async () => {
        const res = await mcp.callTool('create_page', {
          site: subdomain,
          scopeId: 'common',
          name: `stressW${idx}`,
          pattern: `/stress-w-${idx}`,
          meta: { title: `Parallel Page ${idx}`, description: 'PM-0096 parallel write' },
          children: [{ id: `h_${idx}`, reference: headingRef, settings: { text: `Parallel ${idx}`, level: 1 }, children: [] }],
        });
        metricsProjectParallel.record({
          durationMs: res.durationMs,
          status: res.status,
          logicalConflict: res.logicalConflict,
          errorText: res.errorText,
          cfRay: res.cfRay,
          serverTiming: res.serverTiming,
          node: res.node,
        });
      })()),
    );

    // Wave 1c: Registry DB concurrent CAS wave via POST /__mosetta__/scopes
    const scopesInit = await client.request(`${site.origin}/__mosetta__/scopes`);
    if (scopesInit.status !== 200) {
      throw new Error(`GET /__mosetta__/scopes failed (HTTP ${scopesInit.status})`);
    }
    const scopesRevision = JSON.parse(scopesInit.text).revision;
    await Promise.all(
      Array.from({ length: waveSize }, (_, idx) => (async () => {
        const res = await client.request(`${site.origin}/__mosetta__/scopes`, {
          method: 'POST',
          headers: {
            origin: site.origin,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            revision: scopesRevision,
            change: { do: 'create', fields: { title: `Stress Scope ${idx}`, description: 'PM-0096' } },
          }),
        });
        let code = null;
        try {
          code = JSON.parse(res.text)?.error?.code ?? null;
        } catch {
          // ignore
        }
        metricsRegistryScopesCas.record({
          durationMs: res.durationMs,
          status: res.status,
          code,
          logicalConflict: res.status === 409 || code === 'CONFLICT',
          errorText: res.ok ? '' : (res.networkError || client.redact(res.text.slice(0, 240))),
          cfRay: res.cfRay,
          serverTiming: res.serverTiming,
          node: res.node,
        });
      })()),
    );

    // Wave 1d: Registry DB concurrent CAS wave via POST /__mosetta__/members (role define)
    const membersInit = await client.request(`${site.origin}/__mosetta__/members`);
    if (membersInit.status !== 200) {
      throw new Error(`GET /__mosetta__/members failed (HTTP ${membersInit.status})`);
    }
    const membersData = JSON.parse(membersInit.text);
    const membersRevision = membersData.revision;
    const samplePerm = (membersData.permissions ?? []).find((p) => p?.target === 'resource')?.name
      ?? (membersData.permissions ?? [])[0]?.name
      ?? 'content.edit';
    const roleWaveSize = Math.min(25, waveSize);
    await Promise.all(
      Array.from({ length: roleWaveSize }, (_, idx) => (async () => {
        const res = await client.request(`${site.origin}/__mosetta__/members`, {
          method: 'POST',
          headers: {
            origin: site.origin,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            revision: membersRevision,
            change: {
              do: 'define',
              role: {
                projectId: membersData.projectId,
                id: `stress_role_${idx}`,
                title: `Stress Role ${idx}`,
                includes: [],
                allowances: [{ permission: samplePerm, scopeId: 'common' }],
              },
            },
          }),
        });
        let code = null;
        try {
          code = JSON.parse(res.text)?.error?.code ?? null;
        } catch {
          // ignore
        }
        metricsRegistryRolesCas.record({
          durationMs: res.durationMs,
          status: res.status,
          code,
          logicalConflict: res.status === 409 || code === 'CONFLICT',
          errorText: res.ok ? '' : (res.networkError || client.redact(res.text.slice(0, 240))),
          cfRay: res.cfRay,
          serverTiming: res.serverTiming,
          node: res.node,
        });
      })()),
    );
  } catch (error) {
    scenarioError = client.redact(error instanceof Error ? error.message : String(error));
  } finally {
    cleanupResults = await cleanup.runAll();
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
    metricsDraftCas.summarize(),
    metricsProjectParallel.summarize(),
    metricsRegistryScopesCas.summarize(),
    metricsRegistryRolesCas.summarize(),
  ];

  // Analyze findings & anomalies
  const [draftS, parallelS, scopesS, rolesS] = summaries;
  if (draftS.total > 0 && draftS.counts['2xx'] !== 1) {
    findings.push(`project.draft_cas_wave expected 1 winner, got ${draftS.counts['2xx']}`);
  }
  if (scopesS.total > 0 && scopesS.counts['2xx'] !== 1) {
    findings.push(`registry.scopes_cas_wave expected 1 winner, got ${scopesS.counts['2xx']}`);
  }
  if (rolesS.total > 0 && rolesS.counts['2xx'] !== 1) {
    findings.push(`registry.roles_cas_wave expected 1 winner, got ${rolesS.counts['2xx']}`);
  }
  for (const s of summaries) {
    const errCount = s.counts['5xx'] + s.counts.network;
    if (errCount > 0) {
      findings.push(`${s.name}: ${errCount}/${s.total} 5xx/network errors (${JSON.stringify(s.flagCounts)})`);
    }
    if ((s.flagCounts.SQLITE_BUSY ?? 0) > 0) {
      findings.push(`${s.name}: SQLITE_BUSY detected (${s.flagCounts.SQLITE_BUSY})`);
    }
    if ((s.flagCounts.D1_LIMIT ?? 0) > 0) {
      findings.push(`${s.name}: D1 limit/overload detected (${s.flagCounts.D1_LIMIT})`);
    }
  }
  if (parallelS.total > 0 && parallelS.counts['2xx'] < parallelS.total) {
    findings.push(`project.parallel_page_writes: only ${parallelS.counts['2xx']}/${parallelS.total} succeeded`);
  }
  if (quotaBefore && quotaAfter && typeof quotaAfter.owned === 'number' && quotaAfter.owned !== quotaBefore.owned) {
    findings.push(`Quota mismatch after cleanup: before=${quotaBefore.owned}, after=${quotaAfter.owned}`);
  }

  return {
    scenario: 'scenario-1-concurrent-writes',
    target: targetConfig.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { concurrency: waveSize },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    quotaBefore,
    quotaAfter,
    cleanup: cleanupResults,
    metrics: summaries,
    findings,
  };
}
