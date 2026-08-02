import { z } from 'zod';
import { ISOLATE_ENTRY_MODULE, TWireVerdict, VERDICT_VERSION } from './verdictTypes';

// Runner-side validation of the verdict wire format. The verdict is a protocol
// surface between independently released runner and router — every router response is validated;
// a malformed one maps to 502 (the runner never crashes on tenant output). `strict()` everywhere:
// schema evolution goes through the explicit `v` version, not through silently ignored fields.

// artifact paths are STORE-RELATIVE: the runner resolves them against a store from its own
// registry only — a verdict must not be able to point the runner at an arbitrary URL
const storeRelativePath = z.string().min(1).refine(
  (p) => !p.includes('://') && !p.startsWith('/'),
  { message: 'module path must be store-relative (no absolute URLs, no leading slash)' },
);

const storeName = z.enum(['provider-public', 'provider-private', 'content-public', 'content-private']);

const moduleRef = z
  .object({
    store: storeName,
    provider: z.string().min(1).optional(),
    path: storeRelativePath,
  })
  .strict()
  .refine((r) => r.provider === undefined || r.store.startsWith('provider-'), {
    message: 'provider is only valid for provider-* stores',
  });

const isolateInstruction = z
  .object({
    cacheId: z.string().min(1),
    modules: z.record(moduleRef),
    data: z.record(z.unknown()).optional(),
  })
  .strict()
  .refine((i) => Object.prototype.hasOwnProperty.call(i.modules, ISOLATE_ENTRY_MODULE), {
    message: `modules must contain the reserved entry '${ISOLATE_ENTRY_MODULE}'`,
  })
  .refine((i) => !Object.prototype.hasOwnProperty.call(i.modules, 'index.js'), {
    message: '\'index.js\' is reserved for the runner\'s universal glue',
  });

const respondInstruction = z
  .object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),
  })
  .strict();

export const wireVerdictSchema = z.union([
  z.object({ v: z.literal(VERDICT_VERSION), isolate: isolateInstruction }).strict(),
  z.object({ v: z.literal(VERDICT_VERSION), respond: respondInstruction }).strict(),
]);

export class VerdictValidationError extends Error {
  constructor(public readonly issues: z.ZodIssue[]) {
    super(`invalid router verdict: ${issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    this.name = 'VerdictValidationError';
  }
}

export function parseWireVerdict(value: unknown): TWireVerdict {
  const result = wireVerdictSchema.safeParse(value);
  if (!result.success) {
    throw new VerdictValidationError(result.error.issues);
  }
  return result.data;
}
