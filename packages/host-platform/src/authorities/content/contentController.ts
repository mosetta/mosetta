import { IdentityError } from '@mosetta/identity';
import type { IContentMutationPort } from '@mosetta/content';
import { requireContentReuseInput } from '@mosetta/content';
import type { IContentReuseResult, IContentReuseInput } from '@mosetta/content';
import type { TContentCommand } from '@mosetta/content';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';

const actions = new Set(['create', 'fork', 'save', 'discard', 'publish', 'delete', 'move']);
const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/** The project comes from trusted host routing; neither body nor metadata can select it. */
export class RootContentController {
  constructor(private readonly projectId: string, private readonly executor: (projectId: string, originalPass: string) => Promise<IContentMutationPort>,
    private readonly reuse?: (projectId: string, originalPass: string, input: IContentReuseInput) => Promise<IContentReuseResult>) {}

  async handle(request: Request): Promise<Response> {
    const started = Date.now();
    let action: string | null = null;
    try {
      if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
      if (new URL(request.url).search || new URL(request.url).hash) throw new IdentityError('INVALID_REQUEST');
      const authorization = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '');
      if (!authorization || authorization[1].length > 16_384) throw new IdentityError('INVALID_PASS');
      const reader = request.body?.getReader(); const parts: Uint8Array[] = []; let size = 0;
      if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
        size += next.value.byteLength;
        if (size > 16 * 1024 * 1024) {
          await reader.cancel(); return json(413, { error: { code: 'TOO_LARGE' } });
        }
        parts.push(next.value);
      }
      const body = new Uint8Array(size); let offset = 0;
      for (const part of parts) {
        body.set(part, offset); offset += part.byteLength;
      }
      let command: TContentCommand;
      try {
        command = JSON.parse(new TextDecoder().decode(body)) as TContentCommand;
      } catch {
        throw new IdentityError('INVALID_REQUEST');
      }
      if (!command || Object.keys(command).some((key) => key !== 'action' && key !== 'input') || !actions.has(command.action) && (command.action as string) !== 'publishedPrefabs'
        || !command.input || typeof command.input !== 'object' || Array.isArray(command.input)) throw new IdentityError('INVALID_REQUEST');
      action = command.action;
      if ((command.action as string) === 'publishedPrefabs') {
        let input: IContentReuseInput;
        try {
          input = requireContentReuseInput(command.input);
        } catch {
          throw new IdentityError('INVALID_REQUEST');
        }
        if (!this.reuse) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return json(200, await this.reuse(this.projectId, authorization[1], input));
      }
      const executor = await this.executor(this.projectId, authorization[1]);
      const invoke = executor[command.action] as (input: TContentCommand['input']) => Promise<unknown>;
      return json(200, await invoke.call(executor, command.input));
    } catch (error) {
      const safe = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      logTelemetry(safe.status >= 500 ? 'error' : 'warn', 'content.controller.error', {
        projectId: this.projectId, action, status: safe.status, code: safe.code, durationMs: Date.now() - started, error: safeErrorOf(error),
      });
      return json(safe.status, { error: { code: safe.code } });
    }
  }
}
