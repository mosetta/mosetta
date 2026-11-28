import { AppError } from '@mosetta/core';
import type { TAppErrorExposure } from '@mosetta/core';

export type TGithubErrorCode
  = | 'GITHUB_INVALID_KEY'
    | 'GITHUB_INVALID_REPO'
    | 'GITHUB_AUTH_ERROR'
    | 'GITHUB_API_ERROR'
    | 'GITHUB_NETWORK_ERROR'
    | 'GITHUB_ERROR';

export interface IGithubErrorOptions {
  readonly code?: TGithubErrorCode;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Domain error for GitHub App authentication, URL validation, and REST API failures. */
export class GithubError extends AppError {
  constructor(message: string, options: IGithubErrorOptions = {}) {
    super({
      appErrorType: options.code ?? 'GITHUB_ERROR',
      message,
      status: options.status ?? 502,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static invalidKey(parentError?: Error): GithubError {
    return new GithubError('the GitHub app\'s key is no PEM', {
      code: 'GITHUB_INVALID_KEY',
      status: 500,
      exposure: 'internal',
      retryable: false,
      parentError,
    });
  }

  static invalidRepository(fullName: string): GithubError {
    return new GithubError('not a repository name', {
      code: 'GITHUB_INVALID_REPO',
      status: 400,
      exposure: 'public',
      retryable: false,
      details: { repository: fullName },
    });
  }

  static apiRefused(what: string, status: number, snippet = ''): GithubError {
    return new GithubError(`GitHub refused ${what}: ${status}${snippet ? ` ${snippet}` : ''}`, {
      code: 'GITHUB_API_ERROR',
      status,
      exposure: 'internal',
      retryable: status === 429 || status >= 500,
      details: { target: what, httpStatus: status },
    });
  }

  static oauthRefused(reason: string): GithubError {
    return new GithubError(`GitHub refused the sign-in code: ${reason}`, {
      code: 'GITHUB_AUTH_ERROR',
      status: 401,
      exposure: 'public',
      retryable: false,
      details: { reason },
    });
  }

  static networkFailed(what: string, parentError: Error): GithubError {
    return new GithubError(`GitHub request failed for ${what}: ${parentError.message}`, {
      code: 'GITHUB_NETWORK_ERROR',
      status: 502,
      exposure: 'internal',
      retryable: true,
      details: { target: what },
      parentError,
    });
  }
}
