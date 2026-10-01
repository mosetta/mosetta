// SERVER-TIMING: where a request's time went, in the response itself — the browser's DevTools show
// it next to the request (Network → Timing), curl prints it with the headers. Steps are named by
// the layer that measured them (`project`, `epoch`, `route`, `compose`, `render`); a layer below
// adds its own entries to what reaches it, so one header tells the whole path.

export class ServerTiming {
  private readonly entries: string[] = [];

  /** runs `step` and records how long it took under `name` */
  async measure<T>(name: string, step: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      return await step();
    } finally {
      this.add(name, Date.now() - started);
    }
  }

  add(name: string, ms: number, description?: string): void {
    this.entries.push(`${name};dur=${Math.max(0, Math.round(ms))}${description ? `;desc="${description.replace(/["\\]/g, '')}"` : ''}`);
  }

  header(): string {
    return this.entries.join(', ');
  }
}

/** the response with these timings in front of whatever timings it already carries */
export function withServerTiming(response: Response, timing: ServerTiming): Response {
  const own = timing.header();
  if (!own) return response;
  const headers = new Headers(response.headers);
  const below = headers.get('server-timing');
  headers.set('server-timing', below ? `${own}, ${below}` : own);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
