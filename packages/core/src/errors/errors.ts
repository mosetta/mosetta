import { AppError, UnexpectedVariantError } from './appError';

/**
 * Error utilities shared across packages. Coercion of `unknown` values caught
 * in `catch` blocks, causal chain walking, and exhaustiveness assertions live
 * here instead of being repeated at call sites.
 */
export class Errors {
  static toError(value: unknown): Error {
    if (value instanceof Error) {
      return value;
    }

    if (typeof value === 'string') {
      return new Error(value);
    }

    try {
      return new Error(JSON.stringify(value) ?? String(value));
    } catch {
      // safe: circular structures and exotic values still deserve an Error, not a crash
      return new Error(String(value));
    }
  }

  static assertNever(value: never, context?: string): never {
    throw new UnexpectedVariantError(value, context);
  }

  static chain(error: unknown): readonly Error[] {
    const result: Error[] = [];
    const seen = new Set<unknown>();
    let current: unknown = error;

    while (current instanceof Error && !seen.has(current)) {
      seen.add(current);
      result.push(current);
      if (AppError.isAnyAppError(current) && current.parentError) {
        current = current.parentError;
      } else if ('cause' in current && current.cause instanceof Error) {
        current = current.cause;
      } else {
        break;
      }
    }

    return result;
  }
}
