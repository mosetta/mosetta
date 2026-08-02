/**
 * Error utilities shared across packages. Coercion of `unknown` values caught
 * in `catch` blocks lives here, not at call sites.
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
      // circular structures and exotic values still deserve an Error, not a crash
      return new Error(String(value));
    }
  }
}
