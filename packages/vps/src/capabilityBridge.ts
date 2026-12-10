// Layer 1 VPS capability bridge invariants:
// - User Deno isolates never receive raw S3, database, or secret credentials; every privileged
//   operation crosses this loopback HTTP bridge (`POST /__mosetta_vps_cap__`) with a random per-request token.
// - A capability token MUST remain registered until the response body / SSE stream finishes or its
//   `AbortSignal` fires (never released on response-header arrival), bounded by `maxCapabilityLifetimeMs`.
// - Zero Durable Objects or sticky in-memory tenant state: tokens are ephemeral per HTTP invocation.
import { Errors } from '@mosetta/core';
import { dispatchCapabilityCall } from './capabilityHandlers';
import {
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_TOKEN_HEADER,
  capErrorResponse,
  classifyCapability,
} from './edgeRuntimeTypes';
import type { ICapabilityManifest, ITelemetryBinding } from './edgeRuntimeTypes';
import { VpsRuntimeError } from './errors';
import { randomToken } from './vpsEncoding';

export interface ICapabilityBridgeOptions {
  readonly maxCapabilityLifetimeMs: number;
  readonly now: () => number;
  readonly publicReadOrigins: readonly string[];
  readonly publicReadFetch?: (request: Request) => Promise<Response>;
}

interface IActiveCapabilityEntry {
  readonly bindings: Record<string, unknown>;
  readonly manifest: ICapabilityManifest;
  readonly createdAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ITelemetryDrainEntry {
  readonly telemetry: ITelemetryBinding;
  readonly timer: ReturnType<typeof setTimeout>;
}

const TELEMETRY_DRAIN_WINDOW_MS = 3_000;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const unrefable = timer as unknown as { unref?: () => void };
  if (typeof unrefable.unref === 'function') unrefable.unref();
}

/**
 * Manages per-request capability tokens and dispatches loopback HTTP capability calls
 * (`POST /__mosetta_vps_cap__`) from Deno user isolates to host capabilities.
 */
export class CapabilityBridge {
  readonly publicReadToken: string;

  private readonly maxCapabilityLifetimeMs: number;

  private readonly now: () => number;

  private readonly publicReadOriginSet: ReadonlySet<string>;

  private readonly publicReadFetch?: (request: Request) => Promise<Response>;

  private readonly activeCapabilities = new Map<string, IActiveCapabilityEntry>();

  private readonly telemetryDrain = new Map<string, ITelemetryDrainEntry>();

  constructor(options: ICapabilityBridgeOptions) {
    this.maxCapabilityLifetimeMs = Math.max(1_000, options.maxCapabilityLifetimeMs);
    this.now = options.now;
    this.publicReadOriginSet = new Set(options.publicReadOrigins);
    this.publicReadFetch = options.publicReadFetch;
    this.publicReadToken = randomToken(32);
  }

  /** Number of active per-request capability tokens (including open SSE streams). */
  get activeCount(): number {
    return this.activeCapabilities.size;
  }

  /** Registers an active capability token with a safety timeout ceiling and returns an idempotent release hook. */
  register(token: string, bindings: Record<string, unknown>, manifest: ICapabilityManifest): () => void {
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const held = this.activeCapabilities.get(token);
      if (!held) return;
      clearTimeout(held.timer);
      this.activeCapabilities.delete(token);
      const telemetry = held.bindings.TELEMETRY;
      if (classifyCapability('TELEMETRY', telemetry) === 'telemetry') {
        this.scheduleTelemetryDrain(token, telemetry as ITelemetryBinding);
      }
    };
    const timer = setTimeout(release, this.maxCapabilityLifetimeMs);
    unrefTimer(timer);
    this.activeCapabilities.set(token, { bindings, manifest, createdAt: this.now(), timer });
    return release;
  }

  /** Clears all active capability timers and tokens. */
  dispose(): void {
    for (const entry of this.activeCapabilities.values()) clearTimeout(entry.timer);
    this.activeCapabilities.clear();
    for (const entry of this.telemetryDrain.values()) clearTimeout(entry.timer);
    this.telemetryDrain.clear();
  }

  private scheduleTelemetryDrain(token: string, telemetry: ITelemetryBinding): void {
    const existing = this.telemetryDrain.get(token);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.telemetryDrain.delete(token);
    }, TELEMETRY_DRAIN_WINDOW_MS);
    unrefTimer(timer);
    this.telemetryDrain.set(token, { telemetry, timer });
  }

  private consumeTelemetryDrain(token: string, op: string, request: Request): ITelemetryBinding | null {
    if (op !== 'emit' || (request.headers.get(VPS_CAP_BINDING_HEADER) ?? '') !== 'TELEMETRY') return null;
    const drained = this.telemetryDrain.get(token);
    if (!drained) return null;
    clearTimeout(drained.timer);
    this.telemetryDrain.delete(token);
    return drained.telemetry;
  }

  /** Handles an incoming loopback `POST /__mosetta_vps_cap__` capability call from a user isolate. */
  async handleRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return capErrorResponse(405, new VpsRuntimeError('Method not allowed', { status: 405 }));
    }
    const token = request.headers.get(VPS_CAP_TOKEN_HEADER);
    if (!token) {
      return capErrorResponse(403, new VpsRuntimeError('Missing capability token', { status: 403 }));
    }
    const op = request.headers.get(VPS_CAP_OP_HEADER) ?? '';
    if (op === 'public-read' && token === this.publicReadToken && this.publicReadFetch) {
      return this.handlePublicRead(request, this.publicReadFetch);
    }
    const entry = this.activeCapabilities.get(token);
    if (!entry) {
      const drained = this.consumeTelemetryDrain(token, op, request);
      return drained
        ? dispatchCapabilityCall({ kind: 'telemetry', target: drained, op, request })
        : capErrorResponse(403, new VpsRuntimeError('Invalid or expired capability token', { status: 403 }));
    }
    if (op === 'init') {
      return Response.json(entry.manifest, { headers: { 'cache-control': 'no-store' } });
    }
    const bindingName = request.headers.get(VPS_CAP_BINDING_HEADER) ?? '';
    const target = entry.bindings[bindingName];
    const kind = classifyCapability(bindingName, target);
    if (!kind || !target) {
      return capErrorResponse(403, new VpsRuntimeError(`Capability "${bindingName}" is not granted`, { status: 403 }));
    }
    return dispatchCapabilityCall({ kind, target, op, request });
  }

  private async handlePublicRead(
    request: Request,
    publicReadFetch: (req: Request) => Promise<Response>,
  ): Promise<Response> {
    const method = (request.headers.get(VPS_CAP_FETCH_METHOD_HEADER) ?? 'GET').toUpperCase();
    const targetUrl = request.headers.get(VPS_CAP_FETCH_URL_HEADER) ?? '';
    if (method !== 'GET' && method !== 'HEAD') {
      return capErrorResponse(403, new VpsRuntimeError('Public read only allows GET or HEAD', { status: 403 }));
    }
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      // fallback: malformed public read URL returns 400 capability error
      return capErrorResponse(400, new VpsRuntimeError('Invalid public read URL', { status: 400 }));
    }
    if (!this.publicReadOriginSet.has(parsed.origin)) {
      return capErrorResponse(403, new VpsRuntimeError('Origin is not allowed for public read', { status: 403 }));
    }
    try {
      return await publicReadFetch(new Request(parsed.href, { method }));
    } catch (error) {
      return capErrorResponse(502, Errors.toError(error));
    }
  }
}
