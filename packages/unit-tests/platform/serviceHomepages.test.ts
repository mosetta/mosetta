import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ProjectScaffold } from '../../scaffold/src/scaffold';
import {
  checkServiceHomepagePaths,
  findHomepagePlaceholderViolations,
} from '../../../tools/lint/checkServiceHomepages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

describe('PM-0038 first-party service homepages and starter template', () => {
  it('detects forbidden "New site" / "Your site is ready" placeholders', () => {
    const stub = JSON.stringify({
      id: 'home',
      children: [
        { settings: { text: 'New site' } },
        { settings: { text: 'Your site is ready. Open the editor at /workbench to change this page, then publish it.' } },
      ],
    });
    const violations = findHomepagePlaceholderViolations(stub, 'apps/example/site-content/home.json');
    expect(violations.length).toBeGreaterThanOrEqual(2);
  });

  it('passes on all first-party mosetta service homepages (cabinet and playground)', () => {
    const violations = checkServiceHomepagePaths(
      ['apps/cabinet/pages/home/versions', 'apps/playground/pages/home/versions'],
      REPO_ROOT,
    );
    expect(violations).toEqual([]);
  });

  it('generates meaningful EN starter and blank homepages without default placeholder stubs', () => {
    const scaffold = new ProjectScaffold();
    const starter = scaffold.generate({ name: 'acme-web', template: 'starter' });
    const heroComponent = starter.get('tiles/hero/hero.component.tsx') ?? '';
    expect(heroComponent).toContain('Welcome to acme-web');
    expect(heroComponent).toContain('/workbench');
    expect(heroComponent).toContain('/workbench/palettes');
    expect(findHomepagePlaceholderViolations(heroComponent, 'starter/hero')).toEqual([]);

    const blank = scaffold.generate({ name: 'acme-blank', template: 'blank' });
    const welcomeComponent = blank.get('tiles/welcome/welcome.component.tsx') ?? '';
    expect(welcomeComponent).toContain('acme-blank');
    expect(welcomeComponent).toContain('/workbench');
    expect(welcomeComponent).toContain('mosetta add tile myTile');
    expect(findHomepagePlaceholderViolations(welcomeComponent, 'blank/welcome')).toEqual([]);
  });
});
