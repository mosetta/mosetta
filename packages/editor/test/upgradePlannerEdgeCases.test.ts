import { describe, expect, it } from 'vitest';
import {
  applyUpgradeToTree,
  planBatchRollback,
  planProjectUpgrade,
} from '../src/upgrades/upgrades';
import type { ICurrentEntityRollbackState, IUpgradeSourceEntity } from '../src/upgrades/upgrades';

const targetSchema = {
  type: 'object',
  properties: {
    heading: { type: 'string', minLength: 1 },
  },
  required: ['heading'],
  additionalProperties: false,
};

describe('upgradePlanner & rollbackPlanner edge cases', () => {
  it('classifies migration exceptions, missing blocks, nested children, and applies tree rewrites', async () => {
    const entities: IUpgradeSourceEntity[] = [
      {
        kind: 'pages',
        name: 'nested',
        liveRev: 1,
        locked: false,
        hasDrafts: false,
        root: {
          id: 'nested',
          reference: '@acme/kit@1.0.0/root',
          settings: {},
          children: [{
            id: 'outer',
            reference: '@acme/kit@1.0.0/box',
            settings: {},
            children: [{
              id: 'inner',
              reference: '@acme/kit@1.0.0/hero',
              settings: { heading: 'Inside', obsolete: 'drop-me' },
              children: [],
            }],
          }],
        },
      },
      {
        kind: 'pages',
        name: 'crash',
        liveRev: 1,
        locked: false,
        hasDrafts: false,
        root: {
          id: 'crash',
          reference: '@acme/kit@1.0.0/root',
          settings: {},
          children: [{
            id: 'bad',
            reference: '@acme/kit@1.0.0/broken',
            settings: { x: 1 },
            children: [],
          }],
        },
      },
      {
        kind: 'pages',
        name: 'untouched',
        liveRev: 1,
        locked: false,
        hasDrafts: false,
        root: {
          id: 'untouched',
          reference: '@other/kit@1.0.0/root',
          settings: {},
          children: [],
        },
      },
    ];

    const plan = await planProjectUpgrade({
      palette: '@acme/kit',
      toVersion: '2.0.0',
      entities,
      targetCatalog: new Map([
        ['root', { block: 'root', version: '2.0.0', schema: { type: 'object', properties: {} }, hasMigrations: false }],
        ['box', { block: 'box', version: '2.0.0', schema: { type: 'object', properties: {} }, hasMigrations: false }],
        ['hero', { block: 'hero', version: '2.0.0', schema: targetSchema, hasMigrations: false }],
        ['broken', { block: 'broken', version: '2.0.0', schema: targetSchema, hasMigrations: true }],
      ]),
      runMigration: () => Promise.resolve({
        ok: false as const,
        failedStep: '2.0.0',
        message: 'migration crashed',
        appliedSteps: [],
      }),
    });

    const nested = plan.entities.find((e) => e.name === 'nested');
    expect(nested?.light).toBe('yellow');
    expect(nested?.reason).toContain('obsolete');

    const rewritten = applyUpgradeToTree(entities[0].root, '@acme/kit', nested!.nodes);
    expect(rewritten.reference).toBe('@acme/kit@2.0.0/root');
    expect(rewritten.children[0].children[0].reference).toBe('@acme/kit@2.0.0/hero');

    const crash = plan.entities.find((e) => e.name === 'crash');
    expect(crash?.light).toBe('red');
    expect(crash?.reason).toContain('migration crashed');

    expect(plan.entities.find((e) => e.name === 'untouched')).toBeUndefined();
  });

  it('plans rollback for publish and draft batches across missing, already_restored, modified, and ready states', () => {
    const publishBatch = {
      batchId: 'upg-pub',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'publish' as const,
      createdBy: 'u1',
      createdAtMs: 1000,
      rolledBackAtMs: null,
      summary: { applied: 4, skipped: 0, failed: 0 },
      entries: [
        { kind: 'pages' as const, name: 'missing', prevLiveRev: 1, newLiveRev: 2, draftId: null, status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
        { kind: 'pages' as const, name: 'noPrev', prevLiveRev: null, newLiveRev: 2, draftId: null, status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
        { kind: 'pages' as const, name: 'alreadyPrev', prevLiveRev: 1, newLiveRev: 2, draftId: null, status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
        { kind: 'pages' as const, name: 'edited', prevLiveRev: 1, newLiveRev: 2, draftId: null, status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
      ],
    };

    const current = new Map<string, ICurrentEntityRollbackState>([
      ['pages/noPrev', { exists: true, currentLiveRev: 2, draftSeq: null }],
      ['pages/alreadyPrev', { exists: true, currentLiveRev: 1, draftSeq: null }],
      ['pages/edited', { exists: true, currentLiveRev: 3, draftSeq: null }],
    ]);

    const pubPlan = planBatchRollback(publishBatch, current);
    expect(pubPlan.entities.find((e) => e.name === 'missing')?.status).toBe('missing');
    expect(pubPlan.entities.find((e) => e.name === 'noPrev')?.status).toBe('missing');
    expect(pubPlan.entities.find((e) => e.name === 'alreadyPrev')?.status).toBe('already_restored');
    expect(pubPlan.entities.find((e) => e.name === 'edited')?.status).toBe('modified_since_upgrade');

    const draftBatch = {
      ...publishBatch,
      batchId: 'upg-draft',
      mode: 'draft' as const,
      entries: [
        { kind: 'pages' as const, name: 'd1', prevLiveRev: 1, newLiveRev: null, draftId: 'draft-1', status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
        { kind: 'pages' as const, name: 'd2', prevLiveRev: 1, newLiveRev: null, draftId: 'draft-2', status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
        { kind: 'pages' as const, name: 'd3', prevLiveRev: 1, newLiveRev: null, draftId: 'draft-3', status: 'applied' as const, light: 'green' as const, nodeCount: 1 },
      ],
    };
    const draftStates = new Map<string, ICurrentEntityRollbackState>([
      ['pages/d1', { exists: true, currentLiveRev: 1, draftSeq: null }],
      ['pages/d2', { exists: true, currentLiveRev: 1, draftSeq: 3 }],
      ['pages/d3', { exists: true, currentLiveRev: 1, draftSeq: 1 }],
    ]);
    const draftPlan = planBatchRollback(draftBatch, draftStates);
    expect(draftPlan.entities.find((e) => e.name === 'd1')?.status).toBe('already_restored');
    expect(draftPlan.entities.find((e) => e.name === 'd2')?.status).toBe('modified_since_upgrade');
    expect(draftPlan.entities.find((e) => e.name === 'd3')?.status).toBe('ready');
  });
});
