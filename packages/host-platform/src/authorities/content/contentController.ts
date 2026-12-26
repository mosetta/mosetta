import { AppError } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import type { IContentMutationPort, IContentReuseInput, IContentReuseResult, TContentCommand } from '@mosetta/content';
import { requireContentReuseInput } from '@mosetta/content';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';
import type { RootContentExecutor, TManagedContentAction } from './contentExecutor';
import type { TManagedReleaseAction } from './managedPaletteCommands';
import { ReservedRouteError } from './reservedRoutes';
import { UPGRADE_BATCH_ACTIONS } from './upgradeBatchCommands';
import type { TUpgradeBatchCommandAction } from './upgradeBatchCommands';

const MANAGED_ACTIONS = new Set<TManagedContentAction>(['managedDetach', 'managedCopy']);
const MANAGED_RELEASE_ACTIONS = new Set<TManagedReleaseAction>(['managedReleasePlan', 'managedReleaseApply', 'managedReleaseOffer', 'managedReleaseInstall']);
const ACTIONS = new Set(['create', 'fork', 'save', 'discard', 'publish', 'delete', 'move']);
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const json = (status: number, body: unknown): Response => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

type TReuseHandler = (projectId: string, originalPass: string, input: IContentReuseInput) => Promise<IContentReuseResult>;
type TUpgradeBatchHandler = (
  projectId: string,
  originalPass: string,
  command: { readonly action: TUpgradeBatchCommandAction; readonly input: Record<string, unknown> },
) => Promise<unknown>;

export interface IRootContentControllerExtensions {
  readonly reuse?: TReuseHandler;
  readonly upgradeBatches?: TUpgradeBatchHandler;
  readonly managedRelease?: (originalPass: string, action: TManagedReleaseAction, input: Record<string, unknown>) => Promise<unknown>;
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      parts.push(next.value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

interface IRawContentCommand {
  readonly action: string;
  readonly input: Record<string, unknown>;
}

function parseContentCommand(body: Uint8Array): IRawContentCommand {
  let command: unknown;
  try {
    command = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new IdentityError('INVALID_REQUEST');
  const rec = command as Record<string, unknown>;
  const action = typeof rec.action === 'string' ? rec.action : '';
  const validAction = ACTIONS.has(action) || action === 'publishedPrefabs' || UPGRADE_BATCH_ACTIONS.has(action) || MANAGED_ACTIONS.has(action as TManagedContentAction)
    || MANAGED_RELEASE_ACTIONS.has(action as TManagedReleaseAction);
  if (Object.keys(rec).some((key) => key !== 'action' && key !== 'input') || !validAction
    || !rec.input || typeof rec.input !== 'object' || Array.isArray(rec.input)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return { action, input: rec.input as Record<string, unknown> };
}

/** The project comes from trusted host routing; neither body nor metadata can select it. */
export class RootContentController {
  private readonly reuse?: TReuseHandler;

  private readonly upgradeBatches?: TUpgradeBatchHandler;

  private readonly managedRelease?: IRootContentControllerExtensions['managedRelease'];

  constructor(
    private readonly projectId: string,
    private readonly executor: (projectId: string, originalPass: string) => Promise<IContentMutationPort & Partial<Pick<RootContentExecutor, 'managed'>>>,
    extensions?: TReuseHandler | IRootContentControllerExtensions,
  ) {
    if (typeof extensions === 'function') {
      this.reuse = extensions;
    } else if (extensions) {
      this.reuse = extensions.reuse;
      this.upgradeBatches = extensions.upgradeBatches;
      this.managedRelease = extensions.managedRelease;
    }
  }

  private async dispatch(command: IRawContentCommand, pass: string): Promise<unknown> {
    if (command.action === 'publishedPrefabs') {
      let input: IContentReuseInput;
      try {
        input = requireContentReuseInput(command.input);
      } catch {
        throw new IdentityError('INVALID_REQUEST');
      }
      if (!this.reuse) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.reuse(this.projectId, pass, input);
    }
    if (UPGRADE_BATCH_ACTIONS.has(command.action)) {
      if (!this.upgradeBatches) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.upgradeBatches(this.projectId, pass, {
        action: command.action as TUpgradeBatchCommandAction,
        input: command.input,
      });
    }
    if (MANAGED_RELEASE_ACTIONS.has(command.action as TManagedReleaseAction)) {
      if (!this.managedRelease) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.managedRelease(pass, command.action as TManagedReleaseAction, command.input);
    }
    const executor = await this.executor(this.projectId, pass);
    if (MANAGED_ACTIONS.has(command.action as TManagedContentAction)) {
      if (!executor.managed) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return executor.managed(command.action as TManagedContentAction, command.input);
    }
    const key = command.action as keyof IContentMutationPort;
    const invoke = executor[key] as (input: TContentCommand['input']) => Promise<unknown>;
    return invoke.call(executor, command.input as unknown as TContentCommand['input']);
  }

  async handle(request: Request): Promise<Response> {
    const started = Date.now();
    let action: string | null = null;
    try {
      if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
      if (new URL(request.url).search || new URL(request.url).hash) throw new IdentityError('INVALID_REQUEST');
      const authorization = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '');
      if (!authorization || authorization[1].length > 16_384) throw new IdentityError('INVALID_PASS');
      const body = await readBoundedBody(request);
      if (!body) return json(413, { error: { code: 'TOO_LARGE' } });
      const command = parseContentCommand(body);
      action = command.action;
      return json(200, await this.dispatch(command, authorization[1]));
    } catch (error) {
      if (error instanceof ReservedRouteError) {
        logTelemetry('warn', 'content.controller.error', {
          projectId: this.projectId, action, status: 400, code: error.code, durationMs: Date.now() - started, error: safeErrorOf(error),
        });
        return json(400, { error: { code: error.code, message: error.message } });
      }
      // safe: all controller exceptions are logged and converted to bounded HTTP error responses
      if (AppError.isAppError(error, 'UPGRADE_BATCH_CONFLICT')) {
        logTelemetry('warn', 'content.controller.error', {
          projectId: this.projectId, action, status: 409, code: 'CONFLICT', durationMs: Date.now() - started, error: safeErrorOf(error),
        });
        return json(409, { error: { code: 'CONFLICT' } });
      }
      const safe = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      logTelemetry(safe.status >= 500 ? 'error' : 'warn', 'content.controller.error', {
        projectId: this.projectId, action, status: safe.status, code: safe.code, durationMs: Date.now() - started, error: safeErrorOf(error),
      });
      return json(safe.status, { error: { code: safe.code } });
    }
  }
}
