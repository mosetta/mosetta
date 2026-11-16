import { IdentityError } from '../errors/identityError';

/** Bounded streamed bodies, regardless of a missing or misleading Content-Length header. */
export class IdentityBodies {
  private static async text(request: Request, mime: string, limit: number): Promise<string> {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== mime || !request.body
      || Number(request.headers.get('content-length')) > limit) throw new IdentityError('INVALID_REQUEST');
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new IdentityError('INVALID_REQUEST');
        }
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new IdentityError('INVALID_REQUEST');
    } finally {
      reader.releaseLock();
    }
  }

  static async json(request: Request, limit = 4096): Promise<unknown> {
    try {
      return JSON.parse(await IdentityBodies.text(request, 'application/json', limit)) as unknown;
    } catch {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  static async form(request: Request, limit = 4096): Promise<Readonly<Record<string, string>>> {
    const fields = new Map<string, string>();
    for (const [name, value] of new URLSearchParams(await IdentityBodies.text(request, 'application/x-www-form-urlencoded', limit))) {
      if (fields.has(name)) throw new IdentityError('INVALID_REQUEST');
      fields.set(name, value);
    }
    return Object.fromEntries(fields);
  }
}
