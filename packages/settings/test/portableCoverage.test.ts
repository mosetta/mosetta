import { describe, expect, it } from 'vitest';
import {
  checkSettings,
  diffSettingsSchemas,
  runSettingsMigrations,
  selectMigrationSteps,
  synthesizeSampleFromSchema,
  validateMigrationsMap,
} from '../src/portable.mjs';
import {
  diffSettingsSchemas as diffTs,
  settingsIssueLine,
  synthesizeSampleFromSchema as sampleTs,
} from '../src/check';

describe('@mosetta/settings/portable & rich JSON Schema diff/check/sample coverage', () => {
  const complexSchema = {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 2, maxLength: 20, pattern: '^[A-Z]' },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      ratio: { type: 'number', minimum: 0, maximum: 1 },
      active: { type: 'boolean' },
      mode: { type: 'string', enum: ['fast', 'slow'] },
      tag: { const: 'v1' },
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 3,
        items: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
      choice: {
        anyOf: [
          { type: 'string' },
          { type: 'number' },
        ],
      },
      extra: {
        type: 'object',
        additionalProperties: { type: 'string' },
      },
    },
    required: ['title', 'count', 'active', 'mode', 'tag', 'items'],
    additionalProperties: false,
  };

  it('validates all JSON Schema keywords in portable checkSettings and formats issue lines', () => {
    const valid = {
      title: 'Hello',
      count: 2,
      ratio: 0.5,
      active: true,
      mode: 'fast',
      tag: 'v1',
      items: [{ id: 'a' }],
      choice: 'ok',
      extra: { k: 'v' },
    };
    expect(checkSettings(complexSchema, valid)).toEqual([]);

    const bad = {
      title: 'a',
      count: 1.5,
      ratio: 5,
      active: 'nope',
      mode: 'invalid',
      tag: 'v2',
      items: [{ id: 123 }],
      choice: false,
      extra: { k: 42 },
      unknownKey: true,
    };
    const issues = checkSettings(complexSchema, bad);
    expect(issues.length).toBeGreaterThanOrEqual(8);
    expect(settingsIssueLine({ ...issues[0], block: 'hero', nodeId: 'n1' })).toContain(issues[0].message);
  });

  it('synthesizes valid samples and detects breaking diffs consistently in both TS and portable MJS', () => {
    const s1 = synthesizeSampleFromSchema(complexSchema);
    const s2 = sampleTs(complexSchema);
    expect(s1).toEqual(s2);

    const nextSchema = {
      ...complexSchema,
      properties: {
        ...complexSchema.properties,
        title: { type: 'number' }, // type changed
        mode: { type: 'string', enum: ['fast'] }, // enum narrowed
        tag: { const: 'v2' }, // const changed
        items: { type: 'array', items: { type: 'number' } }, // array item type changed
        addedReq: { type: 'string' }, // new required field
      },
      required: ['title', 'count', 'active', 'mode', 'tag', 'items', 'addedReq'],
    };
    delete (nextSchema.properties as Record<string, unknown>).ratio; // removed property

    const portableDiff = diffSettingsSchemas(complexSchema, nextSchema);
    const tsDiff = diffTs(complexSchema, nextSchema);
    expect(portableDiff.breaking.length).toBeGreaterThanOrEqual(5);
    expect(tsDiff.breaking.length).toBe(portableDiff.breaking.length);
  });

  it('validates and runs migration chains via portable.mjs including error paths', () => {
    expect(validateMigrationsMap({ '1.0.0': () => ({}) })).toEqual([]);
    expect(validateMigrationsMap({ 'bad-ver': () => ({}) }).length).toBeGreaterThan(0);
    expect(validateMigrationsMap({ '1.0.0': 'not-fn' as never }).length).toBeGreaterThan(0);
    expect(validateMigrationsMap(null).length).toBeGreaterThan(0);

    const migs = {
      '1.1.0': (s: Record<string, unknown>) => ({ ...s, step1: true }),
      '2.0.0': (s: Record<string, unknown>) => ({ ...s, step2: true }),
    };
    expect(selectMigrationSteps(migs, '1.0.0', '2.0.0')).toEqual(['1.1.0', '2.0.0']);
    const ok = runSettingsMigrations({ settings: { a: 1 }, migrations: migs, fromVersion: '1.0.0', toVersion: '2.0.0' });
    expect(ok).toEqual({ ok: true, settings: { a: 1, step1: true, step2: true }, appliedSteps: ['1.1.0', '2.0.0'] });

    const failing = runSettingsMigrations({
      settings: {},
      migrations: {
        '2.0.0': () => {
          throw new Error('boom');
        },
      },
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    });
    expect(failing).toMatchObject({ ok: false, failedStep: '2.0.0', message: 'boom' });

    const badReturn = runSettingsMigrations({
      settings: {},
      migrations: {
        '2.0.0': () => null as never,
      },
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    });
    expect(badReturn).toMatchObject({ ok: false, failedStep: '2.0.0' });
  });
});
