import { AppError } from './appError';

/** Raised when a palette `package.json#mosetta` or `package.json#exports` declaration is invalid. */
export class ManifestValidationError extends AppError {
  readonly context: string;

  constructor(message: string, context = 'package.json') {
    super({
      appErrorType: 'INVALID_MOSETTA_MANIFEST',
      message: `${context}: ${message}`,
      status: 400,
      exposure: 'internal',
      details: { context },
    });
    this.context = context;
  }
}
