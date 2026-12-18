import crypto from 'node:crypto';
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
 * Scenario 2: Read-after-write race & replica lag detector.
 * Measures stale reads and transient 404s when immediately reading through the load balancer
 * right after publishing pages, editing drafts, and mutating registry scopes/roles.
 */
export async function runScenario2ReadAfterWrite({
  targetConfig,
  e2eSecret,
  iterations = 15,
  readsPerWrite = 3,
  fetchImpl = globalThis.fetch,
}) {
  const cycles = Math.max(3, Math.min(40, Math.trunc(iterations)));
  const fanout = Math.max(1, Math.min(6, Math.trunc(readsPerWrite)));
  const client = new StageClient({ targetConfig, e2eSecret, fetchImpl });
  const cleanup = new CleanupTracker();
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const metricsPageWrite = new MetricsCollector('raw.page_publish_write');
  const metricsPageReadBusted = new MetricsCollector('raw.page_read_busted_query');
  const metricsPageReadClean = new MetricsCollector('raw.page_read_clean_url');
  const metricsDraftEdit = new MetricsCollector('raw.draft_edit_write');
  const metricsDraftRead = new MetricsCollector('raw.draft_immediate_read');
  const metricsScopeWrite = new MetricsCollector('raw.registry_scope_write');
  const metricsScopeRead = new MetricsCollector('raw.registry_scope_read');
  const metricsRoleWrite = new MetricsCollector('raw.registry_role_write');
  const metricsRoleRead = new MetricsCollector('raw.registry_role_read');

  const findings = [];
  const staleEvents = [];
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
      throw new Error(`Test owner quota full before Scenario 2 (${acctBefore.owned}/${acctBefore.limit})`);
    }

    const subdomain = uniqueStressSubdomain('s2');
    const site = await client.createSite(subdomain, { cleanupTracker: cleanup });
    const tokenLabel = `db-stress-s2-${subdomain}`;
    const accessToken = await client.mintProgramToken({ subdomain, label: tokenLabel, cleanupTracker: cleanup });
    const mcp = client.createMcpCaller(accessToken);
    const initRes = await mcp.initialize();
    if (initRes.isError) throw new Error(`MCP initialize failed: ${initRes.errorText}`);

    const blocksRes = await mcp.callTool('list_blocks', { site: subdomain });
    if (blocksRes.isError) throw new Error(`list_blocks failed: ${blocksRes.errorText}`);
    const headingRef = findHeadingReference(blocksRes.parsed);

    // Create initial page for publish read-after-write cycles
    const pageName = 'rawProbe';
    const pagePattern = '/raw-probe';
    const created = await mcp.callTool('create_page', {
      site: subdomain,
      scopeId: 'common',
      name: pageName,
      pattern: pagePattern,
      meta: { title: 'RAW Probe v0', description: 'PM-0096 Scenario 2' },
      children: [{ id: 'rawHead', reference: headingRef, settings: { text: 'RAW_MARKER_INIT', level: 1 }, children: [] }],
    });
    if (created.isError || !created.parsed?.draftId) {
      throw new Error(`create_page failed: ${created.errorText}`);
    }
    const initPub = await mcp.callTool('publish_page', {
      site: subdomain,
      name: pageName,
      target: created.parsed.target,
      draftId: created.parsed.draftId,
      title: 'RAW init',
    });
    if (initPub.isError) throw new Error(`initial publish_page failed: ${initPub.errorText}`);

    // Part A: Page draft edit -> immediate draft read -> publish -> immediate public reads
    for (let iter = 1; iter <= cycles; iter += 1) {
      const nonce = crypto.randomBytes(3).toString('hex');
      const marker = `RAW_MARKER_${iter}_${nonce}`;

      const pageInfo = await mcp.callTool('read_page', { site: subdomain, name: pageName });
      if (pageInfo.isError) {
        metricsDraftRead.record({
          durationMs: pageInfo.durationMs,
          status: pageInfo.status >= 400 ? pageInfo.status : 500,
          errorText: `read_page iter ${iter}: ${pageInfo.errorText}`,
          cfRay: pageInfo.cfRay,
        });
        continue;
      }
      const draftRes = await mcp.callTool('create_draft', {
        site: subdomain,
        name: pageName,
        target: pageInfo.parsed?.target ?? created.parsed.target,
      });
      if (draftRes.isError || !draftRes.parsed?.draftId) {
        metricsDraftEdit.record({
          durationMs: draftRes.durationMs,
          status: draftRes.status >= 400 ? draftRes.status : 500,
          errorText: `create_draft iter ${iter}: ${draftRes.errorText}`,
          cfRay: draftRes.cfRay,
        });
        continue;
      }

      const editRes = await mcp.callTool('edit_draft', {
        site: subdomain,
        name: pageName,
        target: draftRes.parsed.target ?? pageInfo.parsed?.target,
        draftId: draftRes.parsed.draftId,
        seq: draftRes.parsed.seq ?? 1,
        ops: [{ op: 'set', node: 'rawHead', path: ['text'], value: marker }],
      });
      metricsDraftEdit.record({
        durationMs: editRes.durationMs,
        status: editRes.status,
        logicalConflict: editRes.logicalConflict,
        errorText: editRes.errorText,
        cfRay: editRes.cfRay,
      });
      if (editRes.isError) continue;

      // Immediate draft read via read_page
      const readDraft = await mcp.callTool('read_page', {
        site: subdomain,
        name: pageName,
        draftId: draftRes.parsed.draftId,
      });
      const draftBody = JSON.stringify(readDraft.parsed ?? '');
      const draftStale = !readDraft.isError && !draftBody.includes(marker);
      metricsDraftRead.record({
        durationMs: readDraft.durationMs,
        status: readDraft.status,
        staleRead: draftStale,
        errorText: draftStale ? `Draft read missed ${marker}` : readDraft.errorText,
        cfRay: readDraft.cfRay,
      });
      if (draftStale && staleEvents.length < 10) {
        staleEvents.push({ kind: 'draft_read', iter, expected: marker });
      }

      // Publish the draft
      const pubRes = await mcp.callTool('publish_page', {
        site: subdomain,
        name: pageName,
        target: editRes.parsed?.target ?? draftRes.parsed.target,
        draftId: draftRes.parsed.draftId,
        title: `RAW v${iter}`,
      });
      metricsPageWrite.record({
        durationMs: pubRes.durationMs,
        status: pubRes.status,
        logicalConflict: pubRes.logicalConflict,
        errorText: pubRes.errorText,
        cfRay: pubRes.cfRay,
      });
      if (pubRes.isError) continue;

      // Immediate anonymous reads through load balancer (both cache-busted query and clean URL)
      for (let r = 0; r < fanout; r += 1) {
        const bustedUrl = `${site.origin}${pagePattern}?_raw=${iter}-${r}-${nonce}`;
        const busted = await client.request(bustedUrl, {
          useJar: false,
          headers: { 'cache-control': 'no-cache' },
        });
        const bustedStale = busted.status === 200 && !busted.text.includes(marker);
        metricsPageReadBusted.record({
          durationMs: busted.durationMs,
          status: busted.status,
          staleRead: bustedStale,
          errorText: bustedStale ? `Stale HTML on busted URL (expected ${marker})` : (busted.networkError || (busted.status !== 200 ? `HTTP ${busted.status}` : '')),
          cfRay: busted.cfRay,
          serverTiming: busted.serverTiming,
          node: busted.node,
        });
        if ((bustedStale || busted.status === 404) && staleEvents.length < 15) {
          staleEvents.push({ kind: 'page_busted', iter, attempt: r, status: busted.status, stale: bustedStale, cfRay: busted.cfRay, serverTiming: busted.serverTiming });
        }
      }

      const clean = await client.request(`${site.origin}${pagePattern}`, {
        useJar: false,
        headers: { 'cache-control': 'no-cache' },
      });
      const cleanStale = clean.status === 200 && !clean.text.includes(marker);
      metricsPageReadClean.record({
        durationMs: clean.durationMs,
        status: clean.status,
        staleRead: cleanStale,
        errorText: cleanStale ? `Stale HTML on clean URL (expected ${marker})` : (clean.networkError || (clean.status !== 200 ? `HTTP ${clean.status}` : '')),
        cfRay: clean.cfRay,
        serverTiming: clean.serverTiming,
        node: clean.node,
      });
      if ((cleanStale || clean.status === 404) && staleEvents.length < 15) {
        staleEvents.push({ kind: 'page_clean', iter, status: clean.status, stale: cleanStale, cfRay: clean.cfRay, serverTiming: clean.serverTiming });
      }
    }

    // Part B: Registry Scope create -> immediate GET /__mosetta__/scopes (through LB)
    const scopeCycles = Math.min(cycles, 12);
    for (let iter = 1; iter <= scopeCycles; iter += 1) {
      const before = await client.request(`${site.origin}/__mosetta__/scopes`);
      if (before.status !== 200) break;
      const beforeJson = JSON.parse(before.text);
      const scopeTitle = `RAW Scope ${iter} ${crypto.randomBytes(2).toString('hex')}`;

      const writeRes = await client.request(`${site.origin}/__mosetta__/scopes`, {
        method: 'POST',
        headers: { origin: site.origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: beforeJson.revision,
          change: { do: 'create', fields: { title: scopeTitle, description: `iter=${iter}` } },
        }),
      });
      metricsScopeWrite.record({
        durationMs: writeRes.durationMs,
        status: writeRes.status,
        logicalConflict: writeRes.status === 409,
        errorText: writeRes.ok ? '' : client.redact(writeRes.text.slice(0, 200)),
        cfRay: writeRes.cfRay,
      });
      if (writeRes.status !== 200) continue;
      const createdScopeId = JSON.parse(writeRes.text)?.scope?.id;

      // Immediate rapid reads through LB to detect replica lag on registry
      for (let r = 0; r < fanout; r += 1) {
        const readRes = await client.request(`${site.origin}/__mosetta__/scopes`);
        let stale = false;
        if (readRes.status === 200) {
          const readJson = JSON.parse(readRes.text);
          const found = (readJson.scopes ?? []).some((s) => s.id === createdScopeId);
          stale = !found || readJson.revision <= beforeJson.revision;
        }
        metricsScopeRead.record({
          durationMs: readRes.durationMs,
          status: readRes.status,
          staleRead: stale,
          errorText: stale ? `Registry scope ${createdScopeId} missing or revision stale` : (readRes.ok ? '' : `HTTP ${readRes.status}`),
          cfRay: readRes.cfRay,
          node: readRes.node,
        });
        if (stale && staleEvents.length < 20) {
          staleEvents.push({ kind: 'registry_scope', iter, attempt: r, scopeId: createdScopeId });
        }
      }
    }

    // Part C: Registry Role define -> immediate GET /__mosetta__/members (through LB)
    const roleCycles = Math.min(cycles, 12);
    for (let iter = 1; iter <= roleCycles; iter += 1) {
      const before = await client.request(`${site.origin}/__mosetta__/members`);
      if (before.status !== 200) break;
      const beforeJson = JSON.parse(before.text);
      const roleId = `raw_role_${iter}`;
      const title = `RAW Role v${iter}`;
      const samplePerm = (beforeJson.permissions ?? []).find((p) => p?.target === 'resource')?.name
        ?? (beforeJson.permissions ?? [])[0]?.name
        ?? 'content.edit';

      const writeRes = await client.request(`${site.origin}/__mosetta__/members`, {
        method: 'POST',
        headers: { origin: site.origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: beforeJson.revision,
          change: {
            do: 'define',
            role: {
              projectId: beforeJson.projectId,
              id: roleId,
              title,
              includes: [],
              allowances: [{ permission: samplePerm, scopeId: 'common' }],
            },
          },
        }),
      });
      metricsRoleWrite.record({
        durationMs: writeRes.durationMs,
        status: writeRes.status,
        logicalConflict: writeRes.status === 409,
        errorText: writeRes.ok ? '' : client.redact(writeRes.text.slice(0, 200)),
        cfRay: writeRes.cfRay,
      });
      if (writeRes.status !== 200) continue;

      for (let r = 0; r < fanout; r += 1) {
        const readRes = await client.request(`${site.origin}/__mosetta__/members`);
        let stale = false;
        if (readRes.status === 200) {
          const readJson = JSON.parse(readRes.text);
          const found = (readJson.roles ?? []).some((role) => role.id === roleId && role.title === title);
          stale = !found || readJson.revision <= beforeJson.revision;
        }
        metricsRoleRead.record({
          durationMs: readRes.durationMs,
          status: readRes.status,
          staleRead: stale,
          errorText: stale ? `Registry role ${roleId} missing or revision stale` : (readRes.ok ? '' : `HTTP ${readRes.status}`),
          cfRay: readRes.cfRay,
          node: readRes.node,
        });
        if (stale && staleEvents.length < 25) {
          staleEvents.push({ kind: 'registry_role', iter, attempt: r, roleId });
        }
      }
    }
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
    metricsPageWrite.summarize(),
    metricsPageReadBusted.summarize(),
    metricsPageReadClean.summarize(),
    metricsDraftEdit.summarize(),
    metricsDraftRead.summarize(),
    metricsScopeWrite.summarize(),
    metricsScopeRead.summarize(),
    metricsRoleWrite.summarize(),
    metricsRoleRead.summarize(),
  ];

  for (const s of summaries) {
    const staleCount = s.flagCounts.STALE_READ ?? 0;
    const notFound = s.counts['404'] ?? 0;
    const err5xx = s.counts['5xx'] + s.counts.network;
    if (staleCount > 0) {
      findings.push(`${s.name}: ${staleCount}/${s.total} stale reads (${Math.round((staleCount / s.total) * 10000) / 100}%)`);
    }
    if (notFound > 0) {
      findings.push(`${s.name}: ${notFound}/${s.total} transient 404 responses`);
    }
    if (err5xx > 0) {
      findings.push(`${s.name}: ${err5xx}/${s.total} 5xx/network errors`);
    }
  }

  return {
    scenario: 'scenario-2-read-after-write',
    target: targetConfig.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { iterations: cycles, readsPerWrite: fanout },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    quotaBefore,
    quotaAfter,
    cleanup: cleanupResults,
    staleEvents,
    metrics: summaries,
    findings,
  };
}
