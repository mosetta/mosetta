import type { ISqlDatabase } from '@mosetta/tenancy';

const BOOTSTRAP_TABLE_DDL = `CREATE TABLE IF NOT EXISTS _mosetta_vps_bootstrap (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_user_id TEXT
)`;

const textEncoder = new TextEncoder();

function constantTimeEqual(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function jsonNoStore(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...extraHeaders } });
}

/**
 * One-time bootstrap owner provisioning for fresh self-hosted VPS installations (`DEV_IDP_ENABLED=0`).
 * Issues a single-use token only when zero users exist; once consumed, `POST /bootstrap/owner` is
 * permanently closed (HTTP 410 BOOTSTRAP_CLOSED).
 */
export class VpsBootstrapOwner {
  static readonly PATH = '/bootstrap/owner';

  static readonly DDL = BOOTSTRAP_TABLE_DDL;

  static async hashToken(token: string): Promise<string> {
    return sha256Hex(token);
  }

  /**
   * Provisions a one-time bootstrap token strictly if zero users exist and no bootstrap record exists.
   * Returns null when the installation already has users or a previously generated bootstrap record.
   */
  static async ensureToken(
    db: ISqlDatabase,
    now: string = new Date().toISOString(),
  ): Promise<{ readonly token: string; readonly tokenHash: string } | null> {
    await db.prepare(BOOTSTRAP_TABLE_DDL).run();
    const userCount = await db.prepare('SELECT COUNT(*) AS cnt FROM users').first<{ cnt: number }>();
    if (Number(userCount?.cnt ?? 0) > 0) return null;
    const existing = await db.prepare('SELECT id FROM _mosetta_vps_bootstrap WHERE id = 1').first<{ id: number }>();
    if (existing) return null;
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    await db.prepare(
      'INSERT OR IGNORE INTO _mosetta_vps_bootstrap (id, token_hash, created_at) VALUES (1, ?, ?)',
    ).bind(tokenHash, now).run();
    return { token, tokenHash };
  }

  private static readSuppliedToken(request: Request, bodyToken: unknown): string {
    const authMatch = /^Bearer[ \t]+(\S+)$/i.exec(request.headers.get('authorization') ?? '');
    if (authMatch?.[1]) return authMatch[1].trim();
    return typeof bodyToken === 'string' ? bodyToken.trim() : '';
  }

  private static normalizeBootstrapFields(
    body: { readonly email?: unknown; readonly subject?: unknown; readonly oidcIssuer?: unknown },
    defaultIssuer?: string,
  ): { readonly email: string; readonly issuer: string; readonly subject: string } | null {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@') || email.length > 254) return null;
    const rawIssuer = typeof body.oidcIssuer === 'string' ? body.oidcIssuer.trim() : '';
    const issuer = rawIssuer || (defaultIssuer ? defaultIssuer.trim() : '') || 'bootstrap';
    const rawSubject = typeof body.subject === 'string' ? body.subject.trim() : '';
    return { email, issuer, subject: rawSubject || email };
  }

  private static async parsePayload(
    request: Request,
    tokenHash: string,
    defaultIssuer?: string,
  ): Promise<{ readonly email: string; readonly issuer: string; readonly subject: string } | Response> {
    let body: { readonly token?: unknown; readonly email?: unknown; readonly subject?: unknown; readonly oidcIssuer?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      // safe: malformed JSON request body returns 400
      return jsonNoStore(400, { error: { code: 'INVALID_JSON' } });
    }
    const suppliedToken = VpsBootstrapOwner.readSuppliedToken(request, body?.token);
    if (!suppliedToken || !constantTimeEqual(await sha256Hex(suppliedToken), tokenHash)) {
      return jsonNoStore(403, { error: { code: 'INVALID_BOOTSTRAP_TOKEN' } });
    }
    const fields = VpsBootstrapOwner.normalizeBootstrapFields(body, defaultIssuer);
    if (!fields) {
      return jsonNoStore(400, { error: { code: 'INVALID_EMAIL', message: 'A valid owner email is required.' } });
    }
    return fields;
  }

  /** Handles `POST /bootstrap/owner` to create the first installation owner and permanently close bootstrap. */
  static async handle(
    request: Request,
    options: { readonly db: ISqlDatabase | null; readonly defaultIssuer?: string },
  ): Promise<Response | null> {
    if (new URL(request.url).pathname !== VpsBootstrapOwner.PATH) return null;
    if (request.method !== 'POST') {
      return jsonNoStore(405, { error: { code: 'METHOD_NOT_ALLOWED' } }, { allow: 'POST' });
    }
    const db = options.db;
    if (!db) return jsonNoStore(503, { error: { code: 'BOOTSTRAP_UNAVAILABLE' } });

    await db.prepare(BOOTSTRAP_TABLE_DDL).run();
    const row = await db.prepare(
      'SELECT token_hash, consumed_at FROM _mosetta_vps_bootstrap WHERE id = 1',
    ).first<{ token_hash: string; consumed_at: string | null }>();
    const userCount = await db.prepare('SELECT COUNT(*) AS cnt FROM users').first<{ cnt: number }>();
    if (!row || row.consumed_at !== null || Number(userCount?.cnt ?? 0) > 0) {
      return jsonNoStore(410, {
        error: { code: 'BOOTSTRAP_CLOSED', message: 'First-owner bootstrap is already completed and permanently closed.' },
      });
    }

    const parsed = await VpsBootstrapOwner.parsePayload(request, row.token_hash, options.defaultIssuer);
    if (parsed instanceof Response) return parsed;
    const { email, issuer, subject } = parsed;
    const now = new Date().toISOString();
    const userId = `u_${randomHex(16)}`;

    // Atomic single-use CAS: only one caller can ever consume the bootstrap slot.
    const cas = await db.prepare(
      'UPDATE _mosetta_vps_bootstrap SET consumed_at = ?, consumed_user_id = ? WHERE id = 1 AND consumed_at IS NULL',
    ).bind(now, userId).run();
    if ((cas.meta?.changes ?? 0) !== 1) {
      return jsonNoStore(410, {
        error: { code: 'BOOTSTRAP_CLOSED', message: 'First-owner bootstrap is already completed and permanently closed.' },
      });
    }

    const projects = await db.prepare(
      'SELECT p.id FROM projects p INNER JOIN project_roles r ON r.project_id = p.id AND r.id = \'owner\'',
    ).all<{ id: string }>();
    await db.prepare(
      'INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, 50, ?)',
    ).bind(userId, issuer, email, now).run();
    await db.prepare(
      'INSERT INTO identities (user_id, issuer, subject, login, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(userId, issuer, subject, email, now, now).run();
    for (const proj of projects.results) {
      await db.prepare(
        'INSERT OR IGNORE INTO grants (project_id, user_id, role_id) VALUES (?, ?, ?)',
      ).bind(proj.id, userId, 'owner').run();
    }

    return jsonNoStore(200, {
      ok: true,
      userId,
      email,
      issuer,
      subject,
      projectsGranted: projects.results.length,
      bootstrapClosed: true,
    });
  }
}
