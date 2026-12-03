import { describe, expect, it } from 'vitest';
import { referenceIssues } from '../src/publisher';

describe('referenceIssues', () => {
  it('accepts both canonical component IDs and blueprint refs against catalog descriptor IDs', () => {
    const known = new Set([
      '@mosetta/editor@0.0.96/page/component',
      '@mosetta/editor@0.0.96/hostFallback/component',
      '@mosetta/landing@0.0.10/bar/component',
      '@mosetta/blog-kit@0.0.6/forms/button/component',
    ]);
    expect(referenceIssues([
      '@mosetta/editor@0.0.96/page',
      '@mosetta/editor@0.0.96/hostFallback',
      '@mosetta/landing@0.0.10/bar',
      '@mosetta/blog-kit@0.0.6/forms/button',
      '@mosetta/landing@0.0.10/bar/component',
    ], known, 'pages', 'home')).toEqual([]);

    expect(referenceIssues([
      '@mosetta/landing@0.0.10/missing',
      '@mosetta/editor@0.0.96/page',
    ], known, 'pages', 'home')).toEqual([
      'unknown tile reference: @mosetta/landing@0.0.10/missing',
    ]);
  });
});
