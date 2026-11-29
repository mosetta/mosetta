import type { ISiteOfCall } from '@mosetta/server-action/core';
import type { IContentMutationPort } from './mutations';
import { boundedContentValidationIssues, ContentCommandError } from './commandError';
import type { TContentCommandCode } from './commandError';
import { ContentTransportError } from './transport';

export const CONTENT_COMMAND_PATH = '/__mosetta__/content/commands';
export type TContentCommand = {
  [K in keyof IContentMutationPort]: { readonly action: K; readonly input: Parameters<IContentMutationPort[K]>[0] };
}[keyof IContentMutationPort];

const COMMAND_ERROR_CODES = new Set<string>([
  'INVALID_INPUT', 'NOT_FOUND', 'CONFLICT', 'LOCKED', 'ALREADY_EXISTS',
  'NO_DRAFT', 'NO_REVISION', 'TOO_LARGE', 'PUBLISH_VALIDATION',
]);

function parseRefusedCommand(result: { ok?: unknown; code?: unknown; issues?: unknown }): ContentCommandError | null {
  if (result?.ok !== false || typeof result.code !== 'string' || !COMMAND_ERROR_CODES.has(result.code)) return null;
  let issues: string[] | undefined;
  if (result.issues !== undefined) {
    const valid = result.code === 'PUBLISH_VALIDATION'
      && Array.isArray(result.issues)
      && result.issues.length <= 32
      && result.issues.every((issue) => typeof issue === 'string')
      && JSON.stringify(boundedContentValidationIssues(result.issues)) === JSON.stringify(result.issues);
    if (!valid) throw new ContentTransportError(503, 'Invalid content command response');
    issues = [...(result.issues as string[])];
  }
  return new ContentCommandError(result.code as TContentCommandCode, issues);
}

/** The host supplies the invocation's bounded callback. No credential, STORE or network fallback. */
export class HostContentMutations implements IContentMutationPort {
  constructor(private readonly site: ISiteOfCall) {}

  private async call<K extends keyof IContentMutationPort>(
    action: K,
    input: Parameters<IContentMutationPort[K]>[0],
  ): Promise<Awaited<ReturnType<IContentMutationPort[K]>>> {
    let response: Response;
    try {
      response = await this.site.fetch(CONTENT_COMMAND_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, input }),
      });
    } catch {
      throw new ContentTransportError(503, 'Content request unavailable');
    }
    if (!response.ok) throw new ContentTransportError(response.status, 'Content command refused');
    let result: { ok?: unknown; code?: unknown; issues?: unknown };
    try {
      result = await response.json() as typeof result;
    } catch {
      throw new ContentTransportError(503, 'Invalid content command response');
    }
    const refusal = parseRefusedCommand(result);
    if (refusal) throw refusal;
    if (result?.ok !== true) throw new ContentTransportError(503, 'Invalid content command response');
    return result as Awaited<ReturnType<IContentMutationPort[K]>>;
  }

  create(input: Parameters<IContentMutationPort['create']>[0]): ReturnType<IContentMutationPort['create']> {
    return this.call('create', input);
  }

  fork(input: Parameters<IContentMutationPort['fork']>[0]): ReturnType<IContentMutationPort['fork']> {
    return this.call('fork', input);
  }

  save(input: Parameters<IContentMutationPort['save']>[0]): ReturnType<IContentMutationPort['save']> {
    return this.call('save', input);
  }

  discard(input: Parameters<IContentMutationPort['discard']>[0]): ReturnType<IContentMutationPort['discard']> {
    return this.call('discard', input);
  }

  publish(input: Parameters<IContentMutationPort['publish']>[0]): ReturnType<IContentMutationPort['publish']> {
    return this.call('publish', input);
  }

  delete(input: Parameters<IContentMutationPort['delete']>[0]): ReturnType<IContentMutationPort['delete']> {
    return this.call('delete', input);
  }

  move(input: Parameters<IContentMutationPort['move']>[0]): ReturnType<IContentMutationPort['move']> {
    return this.call('move', input);
  }
}
