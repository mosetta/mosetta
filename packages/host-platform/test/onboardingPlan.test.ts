// The plan of a first version: the model's words held to the rules — the home page first and built
// now, at most two more pages now, the rest later with why; and the plan carried into the build's
// task and the project's notes.
import { describe, expect, it } from 'vitest';
import { NOW_PAGES_MAX, planLines, planOf, wishReadOf } from '../src/ai';
import { onboardingNotes, onboardingOf, onboardingTask } from '../src/platform';
import type { IOnboarding } from '../src/platform';

const SHOP = {
  summary: 'A shop of handmade cups: the home, the catalog and a cup\'s page first.',
  pages: [
    { path: '/catalog', title: 'Catalog', now: true, sections: [{ kind: 'header', title: 'Menu' }, { kind: 'catalog', title: 'Cups' }] },
    { path: '/', title: 'Home', now: true, sections: [{ kind: 'hero', title: 'Handmade cups' }, { kind: 'testimonials', title: 'Reviews', now: false }, { kind: 'banner', title: 'Odd one' }] },
    { path: '/product', title: 'A cup', now: true, sections: [{ kind: 'product', title: 'The cup' }] },
    { path: '/about', title: 'About', now: true, sections: [{ kind: 'text', title: 'Our story' }] },
    { path: '/cart', title: 'Cart', now: false, why: 'needs payments — not yet', sections: [{ kind: 'cart', title: 'Cart', now: true }] },
    { path: 'not a path', title: 'Bad' },
    { path: '/cart', title: 'Twice' },
  ],
};

describe('the plan of a first version', () => {
  it('holds the model to the rules: home first and now, at most two more now, unknown kinds as other', () => {
    const plan = planOf(SHOP)!;
    expect(plan.pages.map((p) => `${p.path}:${p.now ? 'now' : 'later'}`)).toEqual(['/:now', '/catalog:now', '/product:now', '/about:later', '/cart:later']);
    expect(plan.pages.filter((p) => p.now)).toHaveLength(NOW_PAGES_MAX);
    expect(plan.pages[0].sections.map((s) => `${s.kind}:${s.now}`)).toEqual(['hero:true', 'testimonials:false', 'other:true']);
    expect(plan.pages.find((p) => p.path === '/cart')?.sections, 'a later page has nothing built now').toEqual([{ kind: 'cart', title: 'Cart', now: false }]);
    expect(planOf({ pages: [] }), 'nothing usable').toBeNull();
    expect(planOf({ pages: [{ path: '/blog', title: 'Blog', now: true, sections: [] }] })?.pages[0], 'a home is made when left out').toMatchObject({ path: '/', now: true });
  });

  it('goes into the build\'s task and the project\'s notes; a plan sent along is checked again', () => {
    const o = onboardingOf({ about: 'cups', plan: SHOP }, 'octocat', new Date(Date.UTC(2026, 10, 7))) as IOnboarding;
    expect(o.plan?.pages.filter((p) => p.now)).toHaveLength(NOW_PAGES_MAX);
    const task = onboardingTask(o);
    expect(task).toContain('build exactly its "now" part');
    expect(task).toContain('- /cart — Cart (needs payments — not yet)');
    expect(task).toContain('@mosetta/ui-kit-react/planned');
    expect(onboardingNotes(o)).toContain('## The plan');
    expect(planLines(o.plan!)).toMatch(/^Build now:\n- \/ — Home: Handmade cups, Reviews \(later\), Odd one/);
    expect((onboardingOf({ about: 'cups', plan: { pages: 'nope' } }, 'octocat') as IOnboarding).plan, 'no plan, no harm').toBeUndefined();
  });
});

describe('the plan\'s summary', () => {
  it('is cut at a sentence\'s end, never mid-word', () => {
    const long = `${'The first version is a shop window. '.repeat(5)}And the rest comes later with the cart and payments.`;
    const plan = planOf({ summary: long, pages: [{ path: '/', title: 'Home', now: true, sections: [] }] })!;
    expect(plan.summary.length).toBeLessThanOrEqual(240);
    expect(plan.summary.endsWith('.')).toBe(true);
  });
});

describe('a section beside the person\'s site', () => {
  it('builds the section in the site\'s look and ends with how to put it under their domain', () => {
    const o = onboardingOf({ from: 'fluencypal.com', about: 'A blog for my English app', scope: 'section' }, 'octocat', new Date(Date.UTC(2026, 10, 8))) as IOnboarding;
    expect(o.scope).toBe('section');
    const task = onboardingTask(o);
    expect(task).toMatch(/^My site stays where it is/);
    expect(task).toContain('Do not carry its pages over');
    expect(task).toContain('rewrite rules');
  });
});

describe('a wish read', () => {
  it('keeps what the model was sure of, in its shape; an address must look like one', () => {
    expect(wishReadOf({ language: 'Russian', hasSite: true, address: 'https://fluencypal.com/', section: true, kind: 'блог' }))
      .toEqual({ language: 'Russian', hasSite: true, address: 'https://fluencypal.com/', section: true, kind: 'блог' });
    expect(wishReadOf({ hasSite: 'maybe', address: 'my site', section: 'yes' })).toEqual({ language: null, hasSite: null, address: null, section: false, kind: null });
    expect(wishReadOf(null).hasSite).toBeNull();
  });
});
