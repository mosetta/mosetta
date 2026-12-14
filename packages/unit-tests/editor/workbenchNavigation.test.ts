import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SLOW_NAVIGATION_MS, WorkbenchNavPolicy } from '../../../packages/editor/tiles/workbench/workbenchNavigation';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('PM-0007 TopProgressBar styling and WorkbenchNavPolicy', () => {
  it('defines NovaContour theme tokens and prefers-reduced-motion rules for progress and skeleton', () => {
    const progressCss = fs.readFileSync(path.resolve(here, '../../ui/css/top-progress-bar.css'), 'utf8');
    expect(progressCss).toContain('prefers-reduced-motion: reduce');
    expect(progressCss).toContain('--nc-accent');

    const navCss = fs.readFileSync(path.resolve(here, '../../editor/tiles/workbench/workbenchNavigation.css'), 'utf8');
    expect(navCss).toContain('prefers-reduced-motion: reduce');
    expect(navCss).toContain('.workbench__nav-item--pending');
    expect(navCss).toContain('.workbench__nav-skeleton');
    expect(navCss).toContain('.workbench__nav-error');
  });

  it('enables shallow transitions only between list sections mounted on a single-segment pattern', () => {
    expect(SLOW_NAVIGATION_MS).toBe(250);
    // List-to-list on /workbench/{kind} uses shallow (0 network round-trips)
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'list', kind: 'pages' }, { view: 'list', kind: 'prefabs' })).toBe(true);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'list', kind: 'pages' }, { view: 'distributions' })).toBe(true);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'distributions' }, { view: 'secrets' })).toBe(true);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'secrets' }, { view: 'roles' })).toBe(true);

    // Home catch-all pattern (/workbench/{...rest}) must NEVER use shallow
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{...rest}', { view: 'home' }, { view: 'list', kind: 'pages' })).toBe(false);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{...rest}', { view: 'list', kind: 'pages' }, { view: 'secrets' })).toBe(false);
    expect(WorkbenchNavPolicy.canUseShallow(null, { view: 'list', kind: 'pages' }, { view: 'secrets' })).toBe(false);

    // Cross-page transitions (to home, editor, studio) never use shallow
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'list', kind: 'pages' }, { view: 'home' })).toBe(false);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'list', kind: 'pages' }, { view: 'editor', kind: 'prefabs', page: 'header' })).toBe(false);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'list', kind: 'pages' }, { view: 'studio' })).toBe(false);
    expect(WorkbenchNavPolicy.canUseShallow('/workbench/{kind}', { view: 'list', kind: 'pages' }, { view: 'editor', kind: 'pages', page: 'home' })).toBe(false);
  });

  it('normalizes pending hrefs and maps safe cross-page prefetch keys', () => {
    expect(WorkbenchNavPolicy.matchesPending('/workbench/pages?scope=blog', 'https://site.test/workbench/pages?scope=blog')).toBe(true);
    expect(WorkbenchNavPolicy.matchesPending('/workbench/pages', '/workbench/prefabs')).toBe(false);
    expect(WorkbenchNavPolicy.matchesPending('/workbench/pages', null)).toBe(false);

    expect(WorkbenchNavPolicy.prefetchKey({ view: 'home' })).toBe('home');
    expect(WorkbenchNavPolicy.prefetchKey({ view: 'list', kind: 'pages' })).toBe('list');
    expect(WorkbenchNavPolicy.prefetchKey({ view: 'secrets' })).toBe('list');
    expect(WorkbenchNavPolicy.prefetchKey({ view: 'editor', page: 'home', kind: 'pages' })).toBeNull();
    expect(WorkbenchNavPolicy.prefetchKey({ view: 'studio' })).toBeNull();
  });
});
