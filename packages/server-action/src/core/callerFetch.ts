/** A private request-bound fetch reference; credentials remain at the trusted host. */
export interface ICallerFetch {
  fetch(request: Request): Promise<Response>;
}

/** A refused private callback keeps its HTTP status across the action boundary. */
export class CallerFetchError extends Error {
  readonly status: number;

  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503;
    this.code = /^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? code : 'CALLER_UNAVAILABLE';
  }
}

/** Reserved per-invocation binding, never application-supplied static module data. */
export const CALLER_OUTBOUND_BINDING = 'CALLER_OUTBOUND';
