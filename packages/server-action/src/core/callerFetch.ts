/** A private request-bound fetch reference; credentials remain at the trusted host. */
export interface ICallerFetch {
  fetch(request: Request): Promise<Response>;
}

/** Reserved per-invocation binding, never application-supplied static module data. */
export const CALLER_OUTBOUND_BINDING = 'CALLER_OUTBOUND';
