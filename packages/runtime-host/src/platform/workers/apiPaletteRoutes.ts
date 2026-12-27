import { SqlRegistry } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { checkClientFacetSource } from '../nativeSchema';

async function isMember(db: ISqlDatabase, projectId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM grants WHERE project_id = ? AND user_id = ? LIMIT 1')
    .bind(projectId, userId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

async function writePaletteSources(
  request: Request,
  db: ISqlDatabase,
  projectId: string,
): Promise<Response> {
  const body = await request.json().catch(() => ({})) as {
    write?: Record<string, string>;
    files?: Record<string, string>;
  };
  const entries = Object.entries(body.write ?? body.files ?? {});
  const maxRow = await db.prepare(
    'SELECT COALESCE(MAX(snapshot), 1) AS snap FROM native_palette_sources WHERE project_id = ?',
  ).bind(projectId).first<{ snap: number }>();
  const nextSnapshot = Number(maxRow?.snap ?? 1) + 1;
  if (entries.length > 0) {
    await db.batch(
      entries.map(([filePath, content]) => db.prepare(
        'INSERT OR REPLACE INTO native_palette_sources (project_id, file_path, content, snapshot) VALUES (?, ?, ?, ?)',
      ).bind(projectId, filePath, content, nextSnapshot)),
    );
  }
  return Response.json({ ok: true, snapshot: nextSnapshot, count: entries.length });
}

export async function handlePaletteSources(options: {
  readonly request: Request;
  readonly db: ISqlDatabase;
  readonly callerId: string;
  readonly subdomain: string;
  readonly action: 'sources' | 'check';
}): Promise<Response> {
  const { request, db, callerId, subdomain, action } = options;
  const project = await new SqlRegistry(db).bySubdomain(subdomain);
  if (!project || project.status !== 'active') return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
  if (!(await isMember(db, project.id, callerId))) {
    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
  }

  if (action === 'sources' && request.method === 'GET') {
    const { results } = await db.prepare(
      'SELECT file_path, content, snapshot FROM native_palette_sources WHERE project_id = ?',
    ).bind(project.id).all<{ file_path: string; content: string; snapshot: number }>();
    const files: Record<string, string> = {};
    let snapshot = 1;
    for (const row of results) {
      files[row.file_path] = row.content;
      if (row.snapshot > snapshot) snapshot = row.snapshot;
    }
    return Response.json({ snapshot, files });
  }
  if (action === 'sources' && request.method === 'POST') return writePaletteSources(request, db, project.id);
  if (action === 'check' && request.method === 'POST') {
    const { results } = await db.prepare(
      'SELECT file_path, content FROM native_palette_sources WHERE project_id = ?',
    ).bind(project.id).all<{ file_path: string; content: string }>();
    const diagnostics = results.flatMap((row) => checkClientFacetSource(row.file_path, row.content));
    return Response.json({ ok: diagnostics.length === 0, diagnostics }, { status: diagnostics.length > 0 ? 400 : 200 });
  }
  return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405 });
}
