// A frozen page that answers for a subtree (the workbench shell at `/workbench/{...rest}`) owns
// every address under its base: a literal route published there would stand in front of it.
import { describe, expect, it } from 'vitest';
import { underFrozenRoute } from '../../content/src/paths';

describe('frozen routes', () => {
  it('a frozen route with a rest tail owns its base and everything under it', () => {
    const frozen = '/workbench/{...rest}';
    for (const taken of ['/workbench', '/workbench/', '/workbench/pages', '/workbench/pages/home', '/workbench/{x}', '/workbench/{...all}', '/workbench?x=1', '/workbench/{...rest}']) {
      expect(underFrozenRoute(taken, frozen), taken).toBe(true);
    }
    // beside it, and above it with a capture in front, the router keeps the frozen page in front
    for (const free of ['/', '/workbenchx', '/work', '/blog/workbench', '/{lang}/workbench', '/{lang}/workbench/pages']) {
      expect(underFrozenRoute(free, frozen), free).toBe(false);
    }
  });

  it('a frozen route without a tail owns itself alone', () => {
    expect(underFrozenRoute('/workbench', '/workbench')).toBe(true);
    expect(underFrozenRoute('/workbench?x=1', '/workbench')).toBe(true);
    expect(underFrozenRoute('/workbench/pages', '/workbench')).toBe(false);
  });

  it('a frozen root tail owns the whole site', () => {
    expect(underFrozenRoute('/anything', '/{...rest}')).toBe(true);
    expect(underFrozenRoute('/', '/{...rest}')).toBe(true);
  });
});
