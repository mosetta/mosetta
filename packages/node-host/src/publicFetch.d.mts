export function createPublicFetch(options?: {
  maxActive?: number;
  timeoutMs?: number;
}): (request: Request) => Promise<Response>;
