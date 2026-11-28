export const INGEST_SECRET_HEADER = 'x-mosetta-ingest-secret';

const BOT_UA_RE = /(?:googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|twitterbot|linkedinbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|bytespider|headlesschrome|playwright|puppeteer|curl\/|wget\/|python-requests|go-http-client)/i;

interface IRateWindow {
  count: number;
  resetAt: number;
}

export interface ITelemetryIngestAuthOptions {
  readonly secret: string;
  readonly browserRateLimitPerMin: number;
  readonly filterBots: boolean;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Handles ingest shared-secret authentication, bot UA filtering, IP extraction, and IP rate limiting. */
export class TelemetryIngestAuth {
  private readonly secret: string;

  private readonly browserRateLimitPerMin: number;

  private readonly filterBots: boolean;

  private readonly rateWindows = new Map<string, IRateWindow>();

  constructor(options: ITelemetryIngestAuthOptions) {
    this.secret = options.secret;
    this.browserRateLimitPerMin = options.browserRateLimitPerMin;
    this.filterBots = options.filterBots;
  }

  isServerAuthorized(request: Request): boolean {
    const provided = request.headers.get(INGEST_SECRET_HEADER) ?? '';
    return constantTimeEqual(provided, this.secret);
  }

  isBot(userAgent: string): boolean {
    return this.filterBots && Boolean(userAgent) && BOT_UA_RE.test(userAgent);
  }

  clientIpOf(request: Request): string {
    const cf = request.headers.get('cf-connecting-ip');
    if (cf) return cf.trim();
    const real = request.headers.get('x-real-ip');
    if (real) return real.trim();
    const xff = request.headers.get('x-forwarded-for');
    if (xff) return xff.split(',')[0]?.trim() ?? 'unknown';
    return 'unknown';
  }

  checkRateLimit(key: string, nowMs: number): boolean {
    let win = this.rateWindows.get(key);
    if (!win || win.resetAt <= nowMs) {
      win = { count: 0, resetAt: nowMs + 60_000 };
      this.rateWindows.set(key, win);
      if (this.rateWindows.size > 10_000) this.rateWindows.clear();
    }
    win.count++;
    return win.count <= this.browserRateLimitPerMin;
  }
}
