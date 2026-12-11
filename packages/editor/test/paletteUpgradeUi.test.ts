import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  RollbackPreviewList,
  UpgradeBatchesList,
  UpgradePlanBody,
} from '../tiles/content/paletteUpgradeSections';
import type { IRollbackPlan, IUpgradeBatch, IUpgradePlan } from '../src/upgrades/upgrades';

describe('PM-0003 Workbench mass palette upgrade UI', () => {
  it('@ui:workbench.distributions.mass-upgrade-and-rollback renders traffic-light plan, blocked editor link, batch history, and rollback dry-run guard', () => {
    const plan: IUpgradePlan = {
      palette: '@acme/kit',
      toVersion: '2.0.0',
      summary: { green: 1, yellow: 1, red: 1, totalEntities: 3, totalNodes: 3 },
      entities: [
        {
          kind: 'pages',
          name: 'home',
          title: 'Home',
          liveRev: 2,
          locked: false,
          hasDrafts: false,
          light: 'green',
          selectedByDefault: true,
          nodes: [{
            nodeId: 'n1',
            block: 'hero',
            fromVersion: '1.0.0',
            toVersion: '2.0.0',
            light: 'green',
            autoMigrated: false,
            appliedSteps: [],
            droppedFields: [],
            issues: [],
            beforeSettings: {},
            afterSettings: {},
          }],
        },
        {
          kind: 'pages',
          name: 'about',
          title: 'About',
          liveRev: 1,
          locked: false,
          hasDrafts: false,
          light: 'yellow',
          selectedByDefault: true,
          reason: 'Auto-migrated via step(s): 2.0.0',
          nodes: [{
            nodeId: 'n2',
            block: 'card',
            fromVersion: '1.0.0',
            toVersion: '2.0.0',
            light: 'yellow',
            autoMigrated: true,
            appliedSteps: ['2.0.0'],
            droppedFields: [],
            issues: [],
            beforeSettings: { title: 'A' },
            afterSettings: { heading: 'A' },
          }],
        },
        {
          kind: 'pages',
          name: 'broken',
          title: 'Broken',
          liveRev: 1,
          locked: false,
          hasDrafts: false,
          light: 'red',
          selectedByDefault: false,
          reason: 'Block "legacy" was removed in version 2.0.0',
          nodes: [{
            nodeId: 'n3',
            block: 'legacy',
            fromVersion: '1.0.0',
            toVersion: '2.0.0',
            light: 'red',
            autoMigrated: false,
            appliedSteps: [],
            droppedFields: [],
            issues: ['Block "legacy" was removed in version 2.0.0'],
            beforeSettings: {},
            afterSettings: {},
          }],
        },
      ],
      notes: [],
    };

    const planHtml = renderToStaticMarkup(createElement(UpgradePlanBody, {
      plan,
      selected: new Set(['pages/home', 'pages/about']),
      publish: false,
      busy: false,
      onToggleEntity: () => undefined,
      onTogglePublish: () => undefined,
    }));
    expect(planHtml).toContain('data-test-id="palette-upgrade-summary"');
    expect(planHtml).toContain('🟢 1');
    expect(planHtml).toContain('🟡 1');
    expect(planHtml).toContain('🔴 1');
    expect(planHtml).toContain('data-test-id="palette-upgrade-open-editor"');
    expect(planHtml).toContain('/workbench/pages/broken');
    expect(planHtml).toContain('data-test-id="palette-upgrade-publish-toggle"');

    const batches: IUpgradeBatch[] = [{
      batchId: 'upg_batch_1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'draft',
      createdBy: 'owner',
      createdAtMs: 1_700_000_000_000,
      rolledBackAtMs: null,
      summary: { applied: 2, skipped: 1, failed: 0 },
      entries: [],
    }];
    const batchesHtml = renderToStaticMarkup(createElement(UpgradeBatchesList, {
      batches,
      busy: false,
      onPreviewRollback: () => undefined,
    }));
    expect(batchesHtml).toContain('data-batch-id="upg_batch_1"');
    expect(batchesHtml).toContain('data-test-id="palette-upgrade-rollback-btn"');

    const rbPlan: IRollbackPlan = {
      batchId: 'upg_batch_1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'publish',
      readyCount: 1,
      modifiedCount: 1,
      entities: [
        { kind: 'pages', name: 'home', prevLiveRev: 1, currentLiveRev: 2, draftId: null, status: 'ready', reason: 'Will restore r1' },
        { kind: 'pages', name: 'about', prevLiveRev: 1, currentLiveRev: 3, draftId: null, status: 'modified_since_upgrade', reason: 'Newer edit r3' },
      ],
      notes: ['Automatic rollback restores page/prefab revisions or drafts only; tile database schema/data migrations are not rolled back automatically.'],
    };
    const rbHtml = renderToStaticMarkup(createElement(RollbackPreviewList, {
      plan: rbPlan,
      force: false,
      onToggleForce: () => undefined,
    }));
    expect(rbHtml).toContain('data-test-id="palette-upgrade-rollback-force"');
    expect(rbHtml).toContain('modified_since_upgrade');
  });
});
