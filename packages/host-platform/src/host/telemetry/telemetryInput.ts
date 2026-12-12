import { TelemetryQueryError, TelemetryQueryParser } from '@mosetta/telemetry/query';
import type { IParsedTelemetryQuery } from '@mosetta/telemetry/query';
import { boundedBody } from '../hostHeaders';

export const TELEMETRY_JSON_HEADERS = { 'cache-control': 'no-store' };

export function telemetryJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: TELEMETRY_JSON_HEADERS });
}

export function telemetryError(status: number, code: string, message: string): Response {
  return telemetryJson({ error: { code, message } }, status);
}

export function telemetryRecord(input: unknown): Readonly<Record<string, unknown>> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TelemetryQueryError('Expected a JSON object', 0);
  }
  return input as Readonly<Record<string, unknown>>;
}

export async function readTelemetryRecord(request: Request, max: number): Promise<Readonly<Record<string, unknown>>> {
  const bytes = await boundedBody(request, max);
  if (!bytes) throw new TelemetryQueryError('Telemetry request exceeds its size limit', 0);
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // safe: discard malformed input before any database operation
    throw new TelemetryQueryError('Expected valid JSON', 0);
  }
  return telemetryRecord(input);
}

export function telemetryText(value: unknown, name: string, bounds: { readonly max: number; readonly allowEmpty?: boolean }): string {
  if (typeof value !== 'string' || value.length > bounds.max || (!bounds.allowEmpty && !value.trim())) {
    throw new TelemetryQueryError(`Invalid ${name} (maximum ${bounds.max} characters)`, 0);
  }
  return value.trim();
}

export function parseSavedMql(text: string): IParsedTelemetryQuery {
  const result = TelemetryQueryParser.parse(text);
  if (!result.ok) throw new TelemetryQueryError(result.error, result.offset);
  return result.query;
}
