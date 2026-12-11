import { describe, expect, it } from 'vitest';
import {
  checkSettings,
  diffSettingsSchemas,
  runSettingsMigrations,
  selectMigrationSteps,
  synthesizeSampleFromSchema,
  validateMigrationsMap,
} from '../src/check';
import { defineMigrations, settingsJsonSchema, z } from '../src/settings';

describe('@mosetta/settings migrations', () => {
  it('selects and runs migration steps in ascending semver order within (from, to]', () => {
    const migrations = defineMigrations({
      '1.0.0': (s) => ({ ...s, shouldNotRun: true }),
      '1.2.0': (s) => ({ ...s, level: Number(s.level ?? 2) + 1 }),
      '1.1.0': (s) => {
        const next = { ...s, heading: s.title };
        delete next.title;
        return next;
      },
      '2.0.0': (s) => ({ ...s, future: true }),
    });

    expect(selectMigrationSteps(migrations, '1.0.0', '1.2.0')).toEqual(['1.1.0', '1.2.0']);
    const result = runSettingsMigrations({
      migrations,
      settings: { title: 'Hello', level: 1 },
      fromVersion: '1.0.0',
      toVersion: '1.2.0',
    });
    expect(result).toEqual({
      ok: true,
      settings: { heading: 'Hello', level: 2 },
      appliedSteps: ['1.1.0', '1.2.0'],
    });
  });

  it('does not mutate caller input and returns structured error when a step throws or returns non-object', () => {
    const input = { title: 'Original' };
    const throwing = defineMigrations({
      '1.1.0': () => {
        throw new Error('bad migration');
      },
    });
    const failed = runSettingsMigrations({
      migrations: throwing,
      settings: input,
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.failedStep).toBe('1.1.0');
      expect(failed.message).toContain('bad migration');
    }
    expect(input).toEqual({ title: 'Original' });

    const nonObject = {
      '1.1.0': () => 'not-an-object' as unknown as Record<string, unknown>,
    };
    const badReturn = runSettingsMigrations({
      migrations: nonObject,
      settings: input,
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
    });
    expect(badReturn.ok).toBe(false);
  });

  it('validates migration map keys and values', () => {
    expect(validateMigrationsMap({ '1.0.1': (s: Record<string, unknown>) => s })).toEqual([]);
    expect(validateMigrationsMap('bad')).toHaveLength(1);
    const issues = validateMigrationsMap({ 'v1.0.0': () => ({}), '1.0.1': 42 });
    expect(issues).toHaveLength(2);
  });
});

describe('@mosetta/settings schema diff & sample synthesis', () => {
  it('detects breaking changes (removed field, new required field, type change, narrowed enum, tightened minLength)', () => {
    const prev = settingsJsonSchema(z.object({
      title: z.string(),
      tone: z.enum(['plain', 'accent', 'loud']),
      count: z.number(),
      legacy: z.string().optional(),
    }));
    const next = settingsJsonSchema(z.object({
      title: z.string().min(3),
      tone: z.enum(['plain', 'accent']),
      count: z.string(),
      slug: z.string(),
      subtitle: z.string().optional(),
    }));

    const diff = diffSettingsSchemas(prev, next);
    expect(diff.hasBreaking).toBe(true);
    const kindsByPath = Object.fromEntries(diff.breaking.map((c) => [`${c.path}:${c.kind}`, true]));
    expect(kindsByPath['legacy:field_removed']).toBe(true);
    expect(kindsByPath['slug:field_added_required']).toBe(true);
    expect(kindsByPath['count:type_changed']).toBe(true);
    expect(kindsByPath['tone:enum_narrowed']).toBe(true);
    expect(kindsByPath['title:constraint_tightened']).toBe(true);
    expect(diff.nonBreaking.some((c) => c.path === 'subtitle' && c.kind === 'field_added_optional')).toBe(true);
  });

  it('treats additive optional fields and widened enums as non-breaking', () => {
    const prev = settingsJsonSchema(z.object({
      tone: z.enum(['plain', 'accent']),
    }));
    const next = settingsJsonSchema(z.object({
      tone: z.enum(['plain', 'accent', 'soft']),
      caption: z.string().optional(),
    }));

    const diff = diffSettingsSchemas(prev, next);
    expect(diff.hasBreaking).toBe(false);
    expect(diff.nonBreaking.length).toBe(2);
  });

  it('synthesizes a valid sample from a JSON Schema', () => {
    const schema = settingsJsonSchema(z.object({
      title: z.string().min(4),
      level: z.literal([1, 2, 3]),
      active: z.boolean(),
      nested: z.object({ label: z.string() }),
    }));
    const sample = synthesizeSampleFromSchema(schema);
    expect(checkSettings(schema, sample)).toEqual([]);
  });
});
