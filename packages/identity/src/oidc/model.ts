export interface IOidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUris: readonly string[];
  readonly clientAuthentication?: 'client_secret_basic' | 'client_secret_post';
  readonly idTokenAlgorithm?: 'RS256' | 'ES256';
  readonly attemptTtlSeconds?: number;
  readonly discoveryTtlSeconds?: number;
  readonly timeoutMs?: number;
}

/** Stored only in the identity service, never in a URL or a palette's bindings. */
export interface IOidcAttempt {
  readonly state: string;
  readonly browserDigest: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly redirectUri: string;
  /** Opaque caller context; the HTTP host validates its return address before beginning. */
  readonly returnTo: string;
  readonly expiresAt: number;
}

export interface IOidcAttemptStore {
  create(attempt: IOidcAttempt): Promise<void>;
  /** Atomically consumes only an unexpired attempt bound to this browser digest. */
  consume(state: string, browserDigest: string, now: number): Promise<IOidcAttempt | null>;
}

export interface IOidcIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly name?: string;
  readonly email?: string;
  readonly emailVerified: boolean;
}

export interface IOidcStart {
  readonly url: string;
  readonly state: string;
  /** The host seals this in a short-lived, host-only HttpOnly cookie for this attempt. */
  readonly browserToken: string;
  readonly expiresAt: number;
}

export interface IOidcResult {
  readonly identity: IOidcIdentity;
  readonly returnTo: string;
}
