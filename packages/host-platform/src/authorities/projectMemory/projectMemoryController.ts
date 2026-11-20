import { IdentityError } from '@mosetta/identity';
import type { IProjectMemory } from '@mosetta/content';
import { createProjectMemorySchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
const projectMemoryCommandSchema = createProjectMemorySchemas(serverSchemaBuilder).command;

/** Trusted Root door: project comes from the native route binding, credential from private forwarding. */
export class RootProjectMemoryController {
  constructor(readonly projectId: string, private readonly open: (projectId: string, originalPass: string) => Promise<IProjectMemory>) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    if (new URL(request.url).search || new URL(request.url).hash) return new Response(null, { status: 400 });
    const bearer = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '');
    if (!bearer || bearer[1].length > 16_384) return new Response(null, { status: 401 });
    try {
      const reader = request.body?.getReader(); const parts: Uint8Array[] = []; let length = 0;
      if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
        length += next.value.byteLength;
        if (length > 64 * 1024) {
          await reader.cancel(); return new Response(null, { status: 413 });
        }
        parts.push(next.value);
      }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset); offset += part.byteLength;
      }
      const parsed = projectMemoryCommandSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) return new Response(null, { status: 400 });
      const command = parsed.data;
      const memory = await this.open(this.projectId, bearer[1]);
      const reply = (body: unknown) => Response.json(body, { headers: { 'cache-control': 'no-store' } });
      switch (command.action) {
        case 'readNotes': return reply(await memory.readNotes());
        case 'createNotes': return reply(await memory.createNotes(command.input));
        case 'saveNotes': return reply(await memory.saveNotes(command.input));
        case 'editNotes': return reply(await memory.editNotes(command.input));
        case 'listResources': return reply(await memory.listResources());
        case 'linkResource': return reply(await memory.linkResource(command.input));
        case 'unlinkResource': return reply(await memory.unlinkResource(command.input));
        case 'readJournal': return reply(await memory.readJournal(command.input));
        case 'addJournal': return reply(await memory.addJournal(command.input));
        case 'move': return reply(await memory.move(command.input));
        case 'delete': return reply(await memory.delete(command.input));
      }
    } catch (error) {
      if (error instanceof SyntaxError) return new Response(null, { status: 400 });
      const safe = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return Response.json({ error: { code: safe.code } }, { status: safe.status, headers: { 'cache-control': 'no-store' } });
    }
  }
}
