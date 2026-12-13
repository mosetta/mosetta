import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { platformPlan } from '../../../apps/platform/stage.mjs';
import { formatDistributionId } from '@mosetta/core/naming';

it('requires published npm palettes and only uploads missing local distributions', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../../apps/platform/package.json', import.meta.url), 'utf8'));
  const kits = ['@mosetta/blog-kit', '@mosetta/ui-kit-react', '@mosetta/i18n-kit'];
  const released = new Set(kits.map((name) => formatDistributionId(name, manifest.dependencies[name])));
  const pending = platformPlan(released);
  expect(pending).toHaveLength(2);
  expect(pending[0]).toMatch(/^@mosetta\/framework@/);
  expect(pending[1]).toMatch(/^@mosetta\/editor@/);
  released.add(pending[0]);
  expect(platformPlan(released)).toEqual([pending[1]]);
  released.add(pending[1]);
  expect(platformPlan(released)).toEqual([]);
  for (const name of kits) {
    const incomplete = new Set(released);
    incomplete.delete(formatDistributionId(name, manifest.dependencies[name]));
    expect(() => platformPlan(incomplete)).toThrow('Publish ' + name);
  }
});
