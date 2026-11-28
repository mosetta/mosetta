import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

/** Base error for all `@mosetta/scaffold` domain failures. */
export abstract class ScaffoldError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

/** Raised when writing scaffold files would overwrite existing files without `overwrite: true`. */
export class ScaffoldConflictError extends ScaffoldError {
  readonly code = 'ALREADY_EXISTS' as const;

  readonly existing: readonly string[];

  constructor(existing: readonly string[], parentError?: Error) {
    const list = [...existing];
    super({
      appErrorType: 'SCAFFOLD_CONFLICT',
      message: `Refusing to overwrite existing scaffold files: ${list.join(', ')}`,
      status: 409,
      exposure: 'public',
      details: { existing: list },
      parentError,
    });
    this.existing = list;
  }
}

/** Raised when scaffold input options fail validation (names, templates, versions, providers). */
export class ScaffoldValidationError extends ScaffoldError {
  readonly field?: string;

  constructor(message: string, field?: string, parentError?: Error) {
    super({
      appErrorType: 'SCAFFOLD_VALIDATION',
      message,
      status: 400,
      exposure: 'public',
      ...(field !== undefined ? { details: { field } } : {}),
      parentError,
    });
    this.field = field;
  }
}

/** Raised when a scaffold target directory or relative output path is unsafe or malformed. */
export class ScaffoldPathError extends ScaffoldError {
  readonly targetPath?: string;

  constructor(message: string, targetPath?: string, parentError?: Error) {
    super({
      appErrorType: 'SCAFFOLD_INVALID_PATH',
      message,
      status: 400,
      exposure: 'public',
      ...(targetPath !== undefined ? { details: { path: targetPath } } : {}),
      parentError,
    });
    this.targetPath = targetPath;
  }
}
