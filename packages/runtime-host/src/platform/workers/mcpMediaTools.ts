import { presignUrl } from '@mosetta/stores';
import { sha256Hex } from '../nativeSchema';
import { decodeBase64Bytes } from '../sqlAdapter';
import { mcpText, strArg } from './mcpContentTools';
import type { IMcpToolContext, IMcpToolOutcome, TMcpToolHandler } from './mcpContentTools';

async function toolMediaUploadUrl(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const resourceId = `res-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const incarnation = `inc-${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
  const ticket = `tkt-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const sha256 = strArg(ctx.args.sha256);
  const contentType = strArg(ctx.args.type ?? ctx.args.contentType, 'image/png');
  const size = Number(ctx.args.size ?? 0);
  const stagingKey = `staging/${ctx.project.id}/${resourceId}/${incarnation}`;
  await ctx.db.prepare(
    'INSERT INTO native_media_tickets (ticket, project_id, resource_id, incarnation, sha256, content_type, size, staging_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(ticket, ctx.project.id, resourceId, incarnation, sha256, contentType, size, stagingKey, ctx.nowIso).run();

  const uploadHeaders: Record<string, string> = { 'content-type': contentType };
  const targetUrl = `${ctx.cfg.s3Origin}/projects/${stagingKey}`;
  const signedUrl = ctx.cfg.s3AccessKeyId && ctx.cfg.s3SecretAccessKey
    ? await presignUrl({
      method: 'PUT',
      url: targetUrl,
      credentials: { accessKeyId: ctx.cfg.s3AccessKeyId, secretAccessKey: ctx.cfg.s3SecretAccessKey },
      headers: uploadHeaders,
      expiresSeconds: 300,
    })
    : targetUrl;

  return {
    result: mcpText({
      ticket,
      upload: { method: 'PUT', url: signedUrl, headers: uploadHeaders },
    }),
  };
}

async function toolCompleteMedia(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const ticket = strArg(ctx.args.ticket);
  const row = await ctx.db.prepare(
    'SELECT resource_id, incarnation, sha256, content_type, staging_key FROM native_media_tickets WHERE ticket = ? AND project_id = ? LIMIT 1',
  ).bind(ticket, ctx.project.id).first<{
    resource_id: string;
    incarnation: string;
    sha256: string;
    content_type: string;
    staging_key: string;
  }>();
  if (!row) return { isError: true, error: 'Unknown upload ticket' };
  const stored = await ctx.env.STORE.get(row.staging_key, 'projects');
  if (!stored.found) return { isError: true, error: 'Staged bytes not found in mosetta-storage' };
  const bytes = stored.bodyBase64 !== undefined
    ? decodeBase64Bytes(stored.bodyBase64)
    : new TextEncoder().encode(stored.body ?? '');
  const actualSha = await sha256Hex(bytes);
  if (row.sha256 && actualSha !== row.sha256) {
    return { isError: true, error: `SHA-256 mismatch: expected ${row.sha256}, got ${actualSha}` };
  }
  await ctx.db.batch([
    ctx.db.prepare(
      'INSERT OR REPLACE INTO native_media_assets (project_id, resource_id, incarnation, sha256, content_type, size, staging_key, published, public_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)',
    ).bind(ctx.project.id, row.resource_id, row.incarnation, actualSha, row.content_type, bytes.byteLength, row.staging_key, ctx.nowIso),
    ctx.db.prepare('DELETE FROM native_media_tickets WHERE ticket = ?').bind(ticket),
  ]);
  return {
    result: mcpText({
      resourceId: row.resource_id,
      incarnation: row.incarnation,
      reference: `/__mosetta__/media/resource/${row.resource_id}/${row.incarnation}`,
      size: bytes.byteLength,
      type: row.content_type,
    }),
  };
}

async function toolPublishMedia(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const resourceId = strArg(ctx.args.resourceId);
  const incarnation = strArg(ctx.args.incarnation);
  const asset = await ctx.db.prepare(
    'SELECT content_type, staging_key FROM native_media_assets WHERE project_id = ? AND resource_id = ? AND incarnation = ? LIMIT 1',
  ).bind(ctx.project.id, resourceId, incarnation).first<{ content_type: string; staging_key: string }>();
  if (!asset) return { isError: true, error: 'Media asset not found' };
  const stored = await ctx.env.STORE.get(asset.staging_key, 'projects');
  if (!stored.found) return { isError: true, error: 'Media bytes missing from storage' };
  const bytes = stored.bodyBase64 !== undefined
    ? decodeBase64Bytes(stored.bodyBase64)
    : new TextEncoder().encode(stored.body ?? '');
  const publicKey = `media/${ctx.project.subdomain}/${resourceId}/${incarnation}`;
  await ctx.env.STORE.put(publicKey, bytes, { bucket: 'cdn', contentType: asset.content_type });
  await ctx.db.prepare(
    'UPDATE native_media_assets SET published = 1, public_key = ? WHERE project_id = ? AND resource_id = ? AND incarnation = ?',
  ).bind(publicKey, ctx.project.id, resourceId, incarnation).run();
  return { result: mcpText({ url: `${ctx.cfg.cdnOrigin}/${publicKey}`, published: true }) };
}

async function toolPlanUpgrade(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const palette = strArg(ctx.args.palette, '@mosetta/ui-kit-react');
  const { results } = await ctx.db.prepare(
    'SELECT name, kind FROM native_pages WHERE project_id = ? ORDER BY kind, name',
  ).bind(ctx.project.id).all<{ name: string; kind: string }>();
  return {
    result: mcpText({
      plan: {
        palette,
        toVersion: strArg(ctx.args.toVersion, '0.0.56'),
        summary: {
          green: results.length,
          yellow: 0,
          red: 0,
          totalEntities: results.length,
          totalNodes: results.length,
        },
        entities: results.map((p) => ({ name: p.name, kind: p.kind, status: 'green' })),
      },
    }),
  };
}

async function toolApplyUpgrade(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const batchId = `ub-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const palette = strArg(ctx.args.palette, '@mosetta/ui-kit-react');
  const toVersion = strArg(ctx.args.toVersion, '0.0.56');
  const mode = ctx.args.publish ? 'publish' : 'draft';
  await ctx.db.prepare(
    'INSERT INTO native_upgrade_batches (batch_id, project_id, palette, to_version, mode, rolled_back, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
  ).bind(batchId, ctx.project.id, palette, toVersion, mode, ctx.nowIso).run();
  return {
    result: mcpText({
      batch: {
        batchId,
        palette,
        toVersion,
        mode,
        rolledBack: false,
        summary: { applied: 0, skipped: 0, failed: 0 },
        entries: [],
      },
    }),
  };
}

async function toolListUpgradeBatches(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const { results } = await ctx.db.prepare(
    'SELECT batch_id, palette, to_version, mode, rolled_back FROM native_upgrade_batches WHERE project_id = ? ORDER BY created_at DESC',
  ).bind(ctx.project.id).all<{ batch_id: string; palette: string; to_version: string; mode: string; rolled_back: number }>();
  return {
    result: mcpText({
      batches: results.map((b) => ({
        batchId: b.batch_id,
        palette: b.palette,
        toVersion: b.to_version,
        mode: b.mode,
        rolledBack: b.rolled_back === 1,
      })),
    }),
  };
}

async function toolRollbackUpgrade(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const batchId = strArg(ctx.args.batchId);
  const dryRun = ctx.args.dryRun !== false;
  const found = await ctx.db.prepare(
    'SELECT batch_id FROM native_upgrade_batches WHERE batch_id = ? AND project_id = ? LIMIT 1',
  ).bind(batchId, ctx.project.id).first<{ batch_id: string }>();
  if (!found) return { isError: true, error: 'Upgrade batch not found' };
  if (!dryRun) {
    await ctx.db.prepare('UPDATE native_upgrade_batches SET rolled_back = 1 WHERE batch_id = ?').bind(batchId).run();
  }
  return { result: mcpText({ batchId, dryRun, rolledBack: !dryRun, entries: [] }) };
}

async function toolLookupTrace(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const traceId = strArg(ctx.args.traceId);
  const { results } = await ctx.db.prepare(
    'SELECT trace_id, name, stage, kind, attrs_json, ts_ms FROM native_telemetry_events WHERE project_id = ? AND trace_id = ? ORDER BY id ASC',
  ).bind(ctx.project.id, traceId).all<{
    trace_id: string;
    name: string;
    stage: string;
    kind: string;
    attrs_json: string;
    ts_ms: number;
  }>();
  return {
    result: mcpText({
      rows: results.map((r) => ({
        traceId: r.trace_id,
        name: r.name,
        stage: r.stage,
        kind: r.kind,
        attrs: JSON.parse(r.attrs_json) as Record<string, unknown>,
        ts: r.ts_ms,
      })),
    }),
  };
}

async function toolTelemetryQuery(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const { results } = await ctx.db.prepare(
    'SELECT trace_id, name, stage, kind, attrs_json, ts_ms FROM native_telemetry_events WHERE project_id = ? ORDER BY id DESC LIMIT 100',
  ).bind(ctx.project.id).all<{
    trace_id: string;
    name: string;
    stage: string;
    kind: string;
    attrs_json: string;
    ts_ms: number;
  }>();
  return {
    result: mcpText({
      rows: results.map((r) => ({
        traceId: r.trace_id,
        name: r.name,
        stage: r.stage,
        kind: r.kind,
        attrs: JSON.parse(r.attrs_json) as Record<string, unknown>,
        ts: r.ts_ms,
      })),
    }),
  };
}

export const MCP_MEDIA_AND_OPS_TOOLS: Readonly<Record<string, TMcpToolHandler>> = {
  media_upload_url: toolMediaUploadUrl,
  complete_media: toolCompleteMedia,
  publish_media: toolPublishMedia,
  plan_upgrade: toolPlanUpgrade,
  apply_upgrade: toolApplyUpgrade,
  list_upgrade_batches: toolListUpgradeBatches,
  rollback_upgrade: toolRollbackUpgrade,
  lookup_trace: toolLookupTrace,
  telemetry_schema: () => Promise.resolve({ result: mcpText({ tables: ['native_telemetry_events'] }) }),
  telemetry_query: toolTelemetryQuery,
  site_health: () => Promise.resolve({ result: mcpText({ status: 'ok' }) }),
  list_dashboards: () => Promise.resolve({ result: mcpText({ dashboards: [] }) }),
  save_dashboard: () => Promise.resolve({ result: mcpText({ saved: true }) }),
};
