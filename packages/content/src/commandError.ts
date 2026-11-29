import { ContentBaseError } from './errors';
import type { TContentMutationResult } from './mutations';

export type TContentCommandCode = Extract<TContentMutationResult, { readonly ok: false }>['code'];

const COMMAND_STATUS: Readonly<Record<TContentCommandCode, number>> = {
  INVALID_INPUT: 400,
  PUBLISH_VALIDATION: 400,
  NOT_FOUND: 404,
  NO_DRAFT: 404,
  NO_REVISION: 404,
  CONFLICT: 409,
  ALREADY_EXISTS: 409,
  TOO_LARGE: 413,
  LOCKED: 423,
};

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

export class ContentCommandError extends ContentBaseError {
  readonly code: TContentCommandCode;

  readonly issues?: string[];

  constructor(code: TContentCommandCode, issues?: readonly string[]) {
    super({
      appErrorType: code,
      message: 'Content command refused',
      status: COMMAND_STATUS[code] ?? 400,
      exposure: 'public',
    });
    this.code = code;
    if (code === 'PUBLISH_VALIDATION' && issues !== undefined) {
      this.issues = boundedContentValidationIssues(issues);
    }
  }
}
