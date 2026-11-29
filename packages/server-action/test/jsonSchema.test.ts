// An action's input schema as JSON Schema — what an assistant reads to call the action as a tool.
// What is pinned: the common zod shapes say what they take (types, bounds, required, enums,
// defaults, descriptions); what JSON Schema cannot say is left out rather than guessed.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ZodJsonSchemaConverter } from '../src/server/jsonSchema';

describe('an input schema as JSON Schema', () => {
  it('an object: its properties, the required ones, nothing else allowed', () => {
    expect(ZodJsonSchemaConverter.convert(z.object({
      name: z.string().min(1).max(40).describe('the page'),
      seq: z.number().int().positive(),
      kind: z.enum(['pages', 'prefabs']).optional(),
      tags: z.array(z.string()).max(5).default([]),
      note: z.string().nullable(),
    }))).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 40, description: 'the page' },
        seq: { type: 'integer', exclusiveMinimum: 0 },
        kind: { type: 'string', enum: ['pages', 'prefabs'] },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 5, default: [] },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
      required: ['name', 'seq', 'note'],
      additionalProperties: false,
    });
  });

  it('a record, a union, a literal, a pattern; a refinement and a lazy tree say what they wrap', () => {
    const node: z.ZodTypeAny = z.lazy(() => z.object({ id: z.string(), children: z.array(node) }));
    const json = ZodJsonSchemaConverter.convert(z.object({
      settings: z.record(z.string(), z.unknown()),
      at: z.union([z.literal('start'), z.number()]),
      route: z.string().regex(/^\//),
      email: z.string().email().refine((v) => v.endsWith('.org')),
      tree: node,
    }).passthrough()) as { properties: Record<string, unknown>; additionalProperties?: unknown };
    expect(json.additionalProperties, 'passthrough: other keys allowed').toBeUndefined();
    expect(json.properties.settings).toEqual({ type: 'object', additionalProperties: {} });
    expect(json.properties.at).toEqual({ anyOf: [{ const: 'start' }, { type: 'number' }] });
    expect(json.properties.route).toEqual({ type: 'string', pattern: '^\\/' });
    expect(json.properties.email).toEqual({ type: 'string', format: 'email' });
    expect((json.properties.tree as { type: string }).type).toBe('object');
  });

  it('none: anything', () => {
    expect(ZodJsonSchemaConverter.convert(null)).toEqual({});
  });
});
