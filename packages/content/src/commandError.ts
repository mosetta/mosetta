import type { TContentMutationResult } from './mutations';
export type TContentCommandCode = Extract<TContentMutationResult, { readonly ok: false }>['code'];

/** Validation text is data for an independently read-authorized caller, never a raw error. */
export function boundedContentValidationIssues(issues: readonly string[]): string[] {
  const result: string[] = [];
  const encoder = new TextEncoder();
  let remaining = 8192;
  for (const issue of issues.slice(0, 32)) {
    if (typeof issue !== 'string' || remaining === 0) break;
    let text = issue.slice(0, 1024);
    while (encoder.encode(text).byteLength > remaining) text = text.slice(0, -1);
    remaining -= encoder.encode(text).byteLength;
    result.push(text);
  }
  return result;
}

export class ContentCommandError extends Error {
  readonly issues?: string[];

  constructor(readonly code: TContentCommandCode, issues?: readonly string[]) {
    super('Content command refused');
    if (code === 'PUBLISH_VALIDATION' && issues !== undefined) this.issues = boundedContentValidationIssues(issues);
  }
}
