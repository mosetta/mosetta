import type { ISiteOfCall } from '@mosetta/server-action/core';
import type { IContentMutationPort } from './mutations';
import { boundedContentValidationIssues, ContentCommandError } from './commandError';
import type { TContentCommandCode } from './commandError';
import { ContentTransportError } from './transport';

export const CONTENT_COMMAND_PATH = '/__mosetta__/content/commands';
export type TContentCommand = { [K in keyof IContentMutationPort]: { readonly action: K; readonly input: Parameters<IContentMutationPort[K]>[0] } }[keyof IContentMutationPort];

/** The host supplies the invocation's bounded callback. No credential, STORE or network fallback. */
export class HostContentMutations implements IContentMutationPort {
  constructor(private readonly site: ISiteOfCall) {}

  private async call<K extends keyof IContentMutationPort>(action: K, input: Parameters<IContentMutationPort[K]>[0]): Promise<Awaited<ReturnType<IContentMutationPort[K]>>> {
    let response: Response;
    try {
      response = await this.site.fetch(CONTENT_COMMAND_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }) });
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
    if (result?.ok === false && typeof result.code === 'string' && ['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT', 'LOCKED', 'ALREADY_EXISTS', 'NO_DRAFT', 'NO_REVISION', 'TOO_LARGE', 'PUBLISH_VALIDATION'].includes(result.code)) {
      let issues: string[] | undefined;
      if (result.issues !== undefined) {
        if (result.code !== 'PUBLISH_VALIDATION' || !Array.isArray(result.issues) || result.issues.length > 32 || !result.issues.every((issue) => typeof issue === 'string')
          || JSON.stringify(boundedContentValidationIssues(result.issues)) !== JSON.stringify(result.issues)) throw new ContentTransportError(503, 'Invalid content command response');
        issues = [...result.issues] as string[];
      }
      throw new ContentCommandError(result.code as TContentCommandCode, issues);
    }
    if (result?.ok !== true) throw new ContentTransportError(503, 'Invalid content command response');
    return result as Awaited<ReturnType<IContentMutationPort[K]>>;
  }

  create(input: Parameters<IContentMutationPort['create']>[0]) {
    return this.call('create', input);
  }

  fork(input: Parameters<IContentMutationPort['fork']>[0]) {
    return this.call('fork', input);
  }

  save(input: Parameters<IContentMutationPort['save']>[0]) {
    return this.call('save', input);
  }

  discard(input: Parameters<IContentMutationPort['discard']>[0]) {
    return this.call('discard', input);
  }

  publish(input: Parameters<IContentMutationPort['publish']>[0]) {
    return this.call('publish', input);
  }

  delete(input: Parameters<IContentMutationPort['delete']>[0]) {
    return this.call('delete', input);
  }

  move(input: Parameters<IContentMutationPort['move']>[0]) {
    return this.call('move', input);
  }
}
