import { describe, expect, it } from 'vitest';
import { DefaultPageManager } from '../src/client/pageManager';
import type { IBlueprint } from '@mosetta/core';

const page = (id: string): IBlueprint => ({ id, reference: '_ns_shop_t_component_n_main_v_0_0_1', pattern: '/', children: [] });

describe('DefaultPageManager', () => {
  it('hands out the page it was born with', () => {
    const manager = new DefaultPageManager(page('home'));
    expect(manager.getCurrentPage().id).toBe('home');
  });

  it('a new tree replaces the old one and every reader is told', () => {
    const manager = new DefaultPageManager(page('home'));
    let told = 0;
    manager.subscribe(() => {
      told++;
    });
    manager.setCurrentPage(page('edited'));
    expect(manager.getCurrentPage().id).toBe('edited');
    expect(told, 'the subscribers re-render against the new tree').toBe(1);
  });

  it('setting the very same tree tells nobody', () => {
    const same = page('home');
    const manager = new DefaultPageManager(same);
    let told = 0;
    manager.subscribe(() => {
      told++;
    });
    manager.setCurrentPage(same);
    expect(told).toBe(0);
  });

  it('an unsubscribed reader stops hearing', () => {
    const manager = new DefaultPageManager(page('home'));
    let told = 0;
    const unsubscribe = manager.subscribe(() => {
      told++;
    });
    unsubscribe();
    manager.setCurrentPage(page('edited'));
    expect(told).toBe(0);
  });
});
