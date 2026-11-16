import { IdentityError } from '../errors/identityError';
import { IdentityService } from './identityService';
import { ProjectAllowances } from '../authorization/policy';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };

/** Public HTTP exposes keys and verified status only; refresh delivery belongs to OAuth/BFF. */
export class IdentityHttpHandler {
  constructor(private readonly service: IdentityService) {}

  private static json(value: unknown, status = 200): Response {
    return Response.json(value, { status, headers: { ...CORS, 'cache-control': 'no-store' } });
  }

  private static bearer(request: Request): string {
    const value = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!value || value.length > 16_384) throw new IdentityError('INVALID_PASS');
    return value;
  }

  private static async query(request: Request): Promise<{ projectId: string; fresh: boolean }> {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body
      || Number(request.headers.get('content-length')) > 4096) throw new IdentityError('INVALID_REQUEST');
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 4096) {
          await reader.cancel();
          throw new IdentityError('INVALID_REQUEST');
        }
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
      }
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new IdentityError('INVALID_REQUEST');
      const value = raw as Record<string, unknown>;
      if (Object.keys(value).some((key) => key !== 'projectId' && key !== 'fresh') || !ProjectAllowances.isId(value.projectId)
        || value.fresh !== undefined && typeof value.fresh !== 'boolean') throw new IdentityError('INVALID_REQUEST');
      return { projectId: value.projectId, fresh: value.fresh === true };
    } catch {
      throw new IdentityError('INVALID_REQUEST');
    } finally {
      reader.releaseLock();
    }
  }

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (!['/.well-known/jwks.json', '/capabilities', '/profile'].includes(path)) return null;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const method = path === '/capabilities' ? 'POST' : 'GET';
    if (request.method !== method) return new Response(null, { status: 405, headers: { ...CORS, allow: method, 'cache-control': 'no-store' } });
    try {
      if (path === '/.well-known/jwks.json') return Response.json(this.service.jwks(), { headers: { ...CORS, 'cache-control': 'public, max-age=600, must-revalidate' } });
      const token = IdentityHttpHandler.bearer(request);
      if (path === '/profile') return IdentityHttpHandler.json(await this.service.profile(token));
      const query = await IdentityHttpHandler.query(request);
      return IdentityHttpHandler.json(await this.service.current(token, query.projectId, { fresh: query.fresh }));
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return IdentityHttpHandler.json({ error: { code: failure.code, message: failure.message } }, failure.status);
    }
  }
}
