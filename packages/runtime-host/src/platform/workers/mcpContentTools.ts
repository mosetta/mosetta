import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import type { INativeWorkerEnv } from '../sqlAdapter';

export interface IApiConfig {
  readonly authOrigin: string;
  readonly internalSecret: string;
  readonly operatorToken: string;
  readonly projectsDomain: string;
  readonly s3Origin: string;
  readonly cdnOrigin: string;
  readonly s3AccessKeyId: string;
  readonly s3SecretAccessKey: string;
}

export interface IMcpToolContext {
  readonly args: Record<string, unknown>;
  readonly project: IProjectRecord;
  readonly db: ISqlDatabase;
  readonly env: INativeWorkerEnv;
  readonly cfg: IApiConfig;
  readonly nowIso: string;
}

export interface IMcpToolOutcome {
  readonly result?: unknown;
  readonly isError?: boolean;
  readonly error?: string;
}

export type TMcpToolHandler = (ctx: IMcpToolContext) => Promise<IMcpToolOutcome>;

export function strArg(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function mcpText(obj: unknown): { readonly content: readonly [{ readonly type: 'text'; readonly text: string }] } {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

async function toolListScopes(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const scopes = await new SqlRegistry(ctx.db).scopes(ctx.project.id);
  return { result: mcpText({ scopes }) };
}

async function toolListPages(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const kind = ctx.args.kind === 'prefabs' ? 'prefabs' : 'pages';
  const { results } = await ctx.db.prepare(
    'SELECT name, pattern, live_rev FROM native_pages WHERE project_id = ? AND kind = ? ORDER BY name',
  ).bind(ctx.project.id, kind).all<{ name: string; pattern: string; live_rev: number | null }>();
  const items = results.map((r) => ({ name: r.name, pattern: r.pattern, liveRev: r.live_rev }));
  return { result: mcpText({ pages: items, prefabs: items }) };
}

async function toolCreatePrefab(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const name = strArg(ctx.args.name, 'cardPrefab');
  const draftId = `dr-${crypto.randomUUID().slice(0, 12)}`;
  const bodyText = JSON.stringify(ctx.args.children ?? ctx.args.tree ?? []);
  await ctx.db.batch([
    ctx.db.prepare(
      'INSERT OR REPLACE INTO native_pages (project_id, kind, name, pattern, live_rev, title, body_text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(ctx.project.id, 'prefabs', name, '', null, name, bodyText, ctx.nowIso),
    ctx.db.prepare(
      'INSERT INTO native_drafts (draft_id, project_id, kind, page_name, seq, title, body_text, pattern, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(draftId, ctx.project.id, 'prefabs', name, 1, name, bodyText, '', ctx.nowIso),
  ]);
  return {
    result: mcpText({
      name,
      draftId,
      target: `prefabs/${name}`,
      reference: `${ctx.project.subdomain}@live/${name}/prefab`,
      seq: 1,
    }),
  };
}

async function toolCreatePage(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const name = strArg(ctx.args.name, 'parityPage');
  const pattern = strArg(ctx.args.pattern, `/${name}`);
  const draftId = `dr-${crypto.randomUUID().slice(0, 12)}`;
  const meta = (ctx.args.meta ?? {}) as { title?: unknown };
  const title = strArg(meta.title ?? ctx.args.title, name);
  const bodyText = JSON.stringify(ctx.args.children ?? []);
  await ctx.db.batch([
    ctx.db.prepare(
      'INSERT OR REPLACE INTO native_pages (project_id, kind, name, pattern, live_rev, title, body_text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(ctx.project.id, 'pages', name, pattern, null, title, bodyText, ctx.nowIso),
    ctx.db.prepare(
      'INSERT INTO native_drafts (draft_id, project_id, kind, page_name, seq, title, body_text, pattern, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(draftId, ctx.project.id, 'pages', name, 1, title, bodyText, pattern, ctx.nowIso),
  ]);
  return { result: mcpText({ name, pattern, draftId, target: `pages/${name}`, seq: 1 }) };
}

async function toolCreateDraft(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const name = strArg(ctx.args.name);
  const page = await ctx.db.prepare(
    'SELECT kind, pattern, title, body_text FROM native_pages WHERE project_id = ? AND name = ? LIMIT 1',
  ).bind(ctx.project.id, name).first<{ kind: string; pattern: string; title: string; body_text: string }>();
  if (!page) return { isError: true, error: 'Page not found' };
  const draftId = `dr-${crypto.randomUUID().slice(0, 12)}`;
  await ctx.db.prepare(
    'INSERT INTO native_drafts (draft_id, project_id, kind, page_name, seq, title, body_text, pattern, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(draftId, ctx.project.id, page.kind, name, 1, page.title, page.body_text, page.pattern, ctx.nowIso).run();
  return { result: mcpText({ name, draftId, target: `${page.kind}/${name}`, seq: 1 }) };
}

function applyDraftOps(
  rawOps: unknown,
  current: { readonly title: string; readonly body: string },
): { readonly title: string; readonly body: string } {
  let title = current.title;
  let body = current.body;
  const ops = Array.isArray(rawOps) ? (rawOps as Record<string, unknown>[]) : [];
  for (const op of ops) {
    if (op.op === 'set' && typeof op.value === 'string') body = `${body} ${op.value}`;
    if (op.op === 'meta' && op.meta && typeof (op.meta as { title?: unknown }).title === 'string') {
      title = (op.meta as { title: string }).title;
    }
  }
  return { title, body };
}

async function toolEditDraft(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const name = strArg(ctx.args.name);
  const draftId = strArg(ctx.args.draftId ?? ctx.args.draft);
  const draft = await ctx.db.prepare(
    'SELECT kind, seq, title, body_text FROM native_drafts WHERE draft_id = ? AND project_id = ? LIMIT 1',
  ).bind(draftId, ctx.project.id).first<{ kind: string; seq: number; title: string; body_text: string }>();
  if (!draft) return { isError: true, error: 'Draft not found' };

  const expectedSeq = typeof ctx.args.seq === 'number'
    ? ctx.args.seq
    : (typeof ctx.args.expectedSeq === 'number' ? ctx.args.expectedSeq : null);
  if (expectedSeq !== null && expectedSeq !== draft.seq) {
    return { isError: true, error: `CONFLICT 412: expected seq ${expectedSeq}, current seq is ${draft.seq}` };
  }

  const next = applyDraftOps(ctx.args.ops, { title: draft.title, body: draft.body_text });
  const nextSeq = draft.seq + 1;
  const updated = await ctx.db.prepare(
    'UPDATE native_drafts SET seq = ?, title = ?, body_text = ?, updated_at = ? WHERE draft_id = ? AND project_id = ? AND seq = ?',
  ).bind(nextSeq, next.title, next.body, ctx.nowIso, draftId, ctx.project.id, draft.seq).run();
  if ((updated.meta.changes ?? 0) === 0) {
    return { isError: true, error: `CONFLICT 412: concurrent modification on draft ${draftId}` };
  }
  return { result: mcpText({ name, draftId, target: `${draft.kind}/${name}`, seq: nextSeq }) };
}

async function toolPublishPage(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const kind = ctx.args.kind === 'prefabs' ? 'prefabs' : 'pages';
  const name = strArg(ctx.args.name);
  const draftId = strArg(ctx.args.draftId ?? ctx.args.draft);
  const page = await ctx.db.prepare(
    'SELECT live_rev, title, body_text, pattern FROM native_pages WHERE project_id = ? AND kind = ? AND name = ? LIMIT 1',
  ).bind(ctx.project.id, kind, name).first<{ live_rev: number | null; title: string; body_text: string; pattern: string }>();
  if (!page) return { isError: true, error: 'Entity not found' };

  const draft = draftId
    ? await ctx.db.prepare(
      'SELECT title, body_text, pattern FROM native_drafts WHERE draft_id = ? AND project_id = ? LIMIT 1',
    ).bind(draftId, ctx.project.id).first<{ title: string; body_text: string; pattern: string }>()
    : null;
  const nextRev = (page.live_rev ?? 0) + 1;
  const stmts = [
    ctx.db.prepare(
      'UPDATE native_pages SET live_rev = ?, title = ?, body_text = ?, pattern = ?, updated_at = ? WHERE project_id = ? AND kind = ? AND name = ?',
    ).bind(
      nextRev,
      draft?.title ?? page.title,
      draft?.body_text ?? page.body_text,
      draft?.pattern ?? page.pattern,
      ctx.nowIso,
      ctx.project.id,
      kind,
      name,
    ),
  ];
  if (draftId) {
    stmts.push(ctx.db.prepare('DELETE FROM native_drafts WHERE draft_id = ? AND project_id = ?').bind(draftId, ctx.project.id));
  }
  await ctx.db.batch(stmts);
  return { result: mcpText({ name, rev: nextRev, published: true }) };
}

async function toolReadPage(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const name = strArg(ctx.args.name);
  const page = await ctx.db.prepare(
    'SELECT name, pattern, live_rev, title, body_text FROM native_pages WHERE project_id = ? AND name = ? LIMIT 1',
  ).bind(ctx.project.id, name).first<{ name: string; pattern: string; live_rev: number | null; title: string; body_text: string }>();
  if (!page) return { isError: true, error: 'Page not found' };
  return {
    result: mcpText({
      name: page.name,
      pattern: page.pattern,
      target: `pages/${page.name}`,
      rev: page.live_rev,
      meta: { title: page.title },
      text: page.body_text,
    }),
  };
}

async function toolSharePreview(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const name = strArg(ctx.args.name);
  const draftId = strArg(ctx.args.draftId ?? ctx.args.draft);
  const hours = typeof ctx.args.hours === 'number' && ctx.args.hours > 0 ? ctx.args.hours : 1;
  const token = `prv-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await ctx.db.prepare(
    'INSERT INTO native_previews (token, project_id, page_name, draft_id, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(token, ctx.project.id, name, draftId, Date.now() + hours * 3_600_000).run();
  const siteOrigin = `https://${ctx.project.subdomain}.${ctx.cfg.projectsDomain}`;
  return { result: mcpText({ url: `${siteOrigin}/__mosetta__/preview/open?token=${token}`, token }) };
}

async function toolDiscardDraft(ctx: IMcpToolContext): Promise<IMcpToolOutcome> {
  const draftId = strArg(ctx.args.draftId ?? ctx.args.draft);
  await ctx.db.prepare('DELETE FROM native_drafts WHERE draft_id = ? AND project_id = ?').bind(draftId, ctx.project.id).run();
  return { result: mcpText({ discarded: true }) };
}

export const MCP_CONTENT_TOOLS: Readonly<Record<string, TMcpToolHandler>> = {
  list_scopes: toolListScopes,
  list_blocks: () => Promise.resolve({
    result: mcpText({
      blocks: [{ name: 'heading', reference: '@mosetta/ui-kit-react@0.0.56/heading', title: 'Heading' }],
    }),
  }),
  describe_block: (ctx) => Promise.resolve({
    result: mcpText({
      reference: strArg(ctx.args.reference ?? ctx.args.block, '@mosetta/ui-kit-react@0.0.56/heading'),
      settingsSchema: { type: 'object', properties: { text: { type: 'string' }, level: { type: 'number' } } },
    }),
  }),
  list_pages: toolListPages,
  create_prefab: toolCreatePrefab,
  create_page: toolCreatePage,
  create_draft: toolCreateDraft,
  edit_draft: toolEditDraft,
  publish_page: toolPublishPage,
  read_page: toolReadPage,
  share_preview: toolSharePreview,
  discard_draft: toolDiscardDraft,
};
