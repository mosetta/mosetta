import { IdentityError } from '@mosetta/identity';
import type { IProjectMemory } from '@mosetta/content';
import { createProjectMemorySchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';

const projectMemoryCommandSchema = createProjectMemorySchemas(serverSchemaBuilder).command;
type TMemoryCommand = ReturnType<typeof projectMemoryCommandSchema.parse>;

const MAX_MEMORY_BODY_BYTES = 64 * 1024;
const reply = (body: unknown): Response => Response.json(body, { headers: { 'cache-control': 'no-store' } });
const fail = (status: number, code: string): Response => Response.json(
  { error: { code } },
  { status, headers: { 'cache-control': 'no-store' } },
);

async function readBoundedMemoryBody(request: Request): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      length += next.value.byteLength;
      if (length > MAX_MEMORY_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      parts.push(next.value);
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

async function dispatchMemoryCommand(memory: IProjectMemory, command: TMemoryCommand): Promise<Response> {
  switch (command.action) {
    case 'readHomeMemory': return reply(await memory.readHomeMemory(command.input));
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
}

/** Trusted Root door: project comes from the native route binding, credential from private forwarding. */
export class RootProjectMemoryController {
  constructor(readonly projectId: string, private readonly open: (projectId: string, originalPass: string) => Promise<IProjectMemory>) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED');
    if (new URL(request.url).search || new URL(request.url).hash) return fail(400, 'INVALID_REQUEST');
    const bearer = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '');
    if (!bearer || bearer[1].length > 16_384) return fail(401, 'UNAUTHORIZED');
    try {
      const bytes = await readBoundedMemoryBody(request);
      if (!bytes) return fail(413, 'PAYLOAD_TOO_LARGE');
      const parsed = projectMemoryCommandSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) return fail(400, 'INVALID_REQUEST');
      const memory = await this.open(this.projectId, bearer[1]);
      return await dispatchMemoryCommand(memory, parsed.data);
    } catch (error) {
      // safe: syntax and identity errors are converted into bounded HTTP responses
      if (error instanceof SyntaxError) return fail(400, 'INVALID_REQUEST');
      const safe = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return fail(safe.status, safe.code);
    }
  }
}
