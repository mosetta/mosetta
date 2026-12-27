import { AppError, Errors } from '@mosetta/core';

export const SITE_EXPORT_PATH = '/__mosetta__/site-export';
export const SITE_IMPORT_PATH = '/__mosetta__/site-import';
export const SITE_IMPORT_MAX_BYTES = 100 * 1024 * 1024;

export type TSiteExportPayload = { readonly filename: string } & (
  { readonly archiveBytes: Uint8Array; readonly archiveStream?: never }
  | { readonly archiveStream: ReadableStream<Uint8Array<ArrayBuffer>>; readonly archiveBytes?: never }
);

export interface ISiteImportSummary {
  readonly targetProjectId: string;
  readonly sourceSubdomain: string;
  readonly contentFilesRestored: number;
  readonly mediaFilesRestored: number;
  readonly appDatabaseRestored: boolean;
}

export interface ISitePortabilityHere {
  exportSite(): Promise<TSiteExportPayload>;
  importSite(archiveBytes: Uint8Array): Promise<ISiteImportSummary>;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

function errorStatusOf(caught: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  if (caught instanceof AppError) {
    const status = caught.appErrorType === 'BACKUP_INTEGRITY_ERROR' ? 422 : (caught.status ?? 400);
    return { status, code: caught.appErrorType, message: caught.publicMessage ?? caught.message };
  }
  return { status: 500, code: 'PORTABILITY_FAILED', message: Errors.toError(caught).message.slice(0, 240) };
}

/** Handles `GET /__mosetta__/site-export` for an authorized project owner. */
export async function handleSiteExport(
  request: Request,
  here: ISitePortabilityHere | null | undefined,
  owner: boolean,
): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } });
  if (!owner) return json(403, { error: { code: 'OWNER_ONLY', message: 'only an owner of the project may export this site' } });
  if (!here) return json(501, { error: { code: 'PORTABILITY_UNAVAILABLE', message: 'this host does not support site archive export' } });

  try {
    const { archiveBytes, archiveStream, filename } = await here.exportSite();
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    return new Response(archiveStream ?? new Uint8Array(archiveBytes), {
      status: 200,
      headers: {
        'content-type': 'application/gzip',
        'content-disposition': `attachment; filename="${safeName}"`,
        'cache-control': 'private, no-store',
      },
    });
  } catch (caught) {
    // fallback: convert domain/transport errors into structured JSON error response
    const err = errorStatusOf(caught);
    return json(err.status, { error: { code: err.code, message: err.message } });
  }
}

async function readBoundedImportBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      length += next.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        return null;
      }
      parts.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

/** Handles `POST /__mosetta__/site-import` for an authorized project owner. */
export async function handleSiteImport(
  request: Request,
  here: ISitePortabilityHere | null | undefined,
  owner: boolean,
): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'POST only' } });
  if (!owner) return json(403, { error: { code: 'OWNER_ONLY', message: 'only an owner of the project may import into this site' } });
  if (!here) return json(501, { error: { code: 'PORTABILITY_UNAVAILABLE', message: 'this host does not support site archive import' } });

  const declaredLength = Number.parseInt(request.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declaredLength) && declaredLength > SITE_IMPORT_MAX_BYTES) {
    return json(413, { error: { code: 'ARCHIVE_TOO_LARGE', message: `Archive exceeds maximum size of ${SITE_IMPORT_MAX_BYTES} bytes` } });
  }

  const bytes = await readBoundedImportBody(request, SITE_IMPORT_MAX_BYTES);
  if (!bytes) {
    return json(413, { error: { code: 'ARCHIVE_TOO_LARGE', message: `Archive exceeds maximum size of ${SITE_IMPORT_MAX_BYTES} bytes` } });
  }
  if (bytes.byteLength === 0) {
    return json(400, { error: { code: 'EMPTY_ARCHIVE', message: 'Request body must contain a .tar.gz site archive' } });
  }

  try {
    const summary = await here.importSite(bytes);
    return json(200, { ok: true, ...summary });
  } catch (caught) {
    // fallback: convert domain/transport errors into structured JSON error response
    const err = errorStatusOf(caught);
    return json(err.status, { error: { code: err.code, message: err.message } });
  }
}
