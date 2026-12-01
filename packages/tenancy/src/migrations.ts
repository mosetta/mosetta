// The registry's baseline schema as a module — the same SQL as ../migrations/0001_init.sql,
// applied by hosts that run migrations themselves (a project's SQLite object, tests) instead of wrangler.
// Kept in sync with ../migrations by packages/tenancy/test/migrations.test.ts.
import { SCHEMA_TABLES_PART_1 } from './migrations/schemaTablesPart1';
import { SCHEMA_TABLES_PART_2 } from './migrations/schemaTablesPart2';
import { SCHEMA_TABLES_PART_3 } from './migrations/schemaTablesPart3';
import { SCHEMA_TABLES_PART_4 } from './migrations/schemaTablesPart4';
import { SCHEMA_INDEXES_AND_VIEWS } from './migrations/schemaIndexesAndViews';
import { SCHEMA_TRIGGERS_PART_1 } from './migrations/schemaTriggersPart1';
import { SCHEMA_TRIGGERS_PART_2 } from './migrations/schemaTriggersPart2';
import type { IMigration } from './migrations/types';

export type { IMigration };

const BASELINE_SQL = [
  SCHEMA_TABLES_PART_1,
  SCHEMA_TABLES_PART_2,
  SCHEMA_TABLES_PART_3,
  SCHEMA_TABLES_PART_4,
  SCHEMA_INDEXES_AND_VIEWS,
  SCHEMA_TRIGGERS_PART_1,
  SCHEMA_TRIGGERS_PART_2,
].join('\n');

export const REGISTRY_MIGRATIONS: readonly IMigration[] = [
  { name: '0001_init', sql: BASELINE_SQL },
];
