// Moving a site in: the person's word checked as the cabinet takes it, and the assistant's first
// task made of it — left for the new site's memory to hand to whoever started it (tests: editor/memory).
import { describe, expect, it } from 'vitest';
import { onboardingOf, onboardingTask, waitingTaskOf } from '../src/platform';
import type { IOnboarding } from '../src/platform';

const NOW = new Date('2026-11-04T10:00:00Z');
describe('moving a site in', () => {
  it('takes an address (a bare host too), answers and words; refuses what is no web address, and nothing at all', () => {
    expect(onboardingOf({ from: 'fluencypal.com', about: '' }, 'octocat', NOW)).toEqual({
      from: 'https://fluencypal.com/', about: null, answers: [], facts: null, by: 'octocat', at: NOW.toISOString(),
    });
    expect(onboardingOf({ answers: [{ question: 'Do you have a site already?', answer: 'No' }, { question: '', answer: 'x' }] }, 'octocat', NOW))
      .toMatchObject({ from: null, answers: [{ question: 'Do you have a site already?', answer: 'No' }] });
    expect(onboardingOf({ from: 'a.dev', facts: { platform: 'Next.js', pad: 'x'.repeat(30_000) } }, 'octocat'), 'facts too large are dropped, not refused').toMatchObject({ facts: null });
    expect(onboardingOf({ from: 'javascript:alert(1)' }, 'octocat')).toMatch(/not a web address/);
    expect(onboardingOf({ from: '', about: ' ' }, 'octocat')).toMatch(/address, the answers, or a few words/);
    expect(onboardingOf('fluencypal.com', 'octocat')).toMatch(/an object/);
  });

  it('keeps the language, who the person is and what should come over — the task talks to them so', () => {
    const o = onboardingOf({ from: 'andy-web.dev', language: 'Russian', role: 'owner', scope: 'whole' }, 'octocat', NOW) as IOnboarding;
    expect(o).toMatchObject({ language: 'Russian', role: 'owner', scope: 'whole' });
    expect(onboardingOf({ from: 'a.dev', scope: 'everything' }, 'octocat'), 'an unknown scope is dropped').not.toHaveProperty('scope');
    const task = onboardingTask(o);
    expect(task).toContain('Answer me in Russian.');
    expect(task, 'a site moved keeps its texts').toContain('stay in the language my site has them in');
    expect(task).toContain('plain words only');
    expect(task, 'the whole site, by its scope').toContain('other pages the same way');
    const fresh = onboardingTask({ ...o, from: null, role: 'a teacher' });
    expect(fresh).toContain('Write the site\'s texts in Russian');
    expect(fresh, 'a role in their own words').toContain('About me: a teacher.');
  });

  it('the task looks at the old site, matches its look, writes its own blocks, builds and compares — publishing only the new frame', () => {
    const moved = onboardingTask({
      from: 'https://andy-web.dev/', about: 'My portfolio for Upwork', by: 'octocat', at: '',
      answers: [{ question: 'What should come over?', answer: 'The whole site' }],
      facts: { platform: 'Next.js', host: 'Vercel', fonts: ['JetBrains Mono'], colors: ['#0a0e14'], animations: 7, canvases: 1, videos: 14, outline: ['h1: Andy'] },
    });
    for (const expected of ['https://andy-web.dev/', 'look_at_page', 'read_web_page', 'theme', 'code tools', 'release them', 'Compare', 'My portfolio for Upwork', 'Next.js on Vercel', 'JetBrains Mono', '7 CSS animations', 'other pages the same way', 'publish them, so my page drafts show the new look', 'Publish nothing else']) {
      expect(moved, expected).toContain(expected);
    }
    const fresh = onboardingTask({ from: null, about: 'A bakery', by: 'octocat', at: '', answers: [], facts: null });
    expect(fresh).not.toContain('read_web_page');
    expect(fresh).toContain('A bakery');
    expect(fresh).toContain('Publish nothing else');
  });

  it('the task as it waits on the new site: for the person who started it, made of their word', () => {
    const moving = onboardingOf({ from: 'https://fluencypal.com/' }, 'Octocat', NOW);
    if (typeof moving === 'string') throw new Error(moving);
    expect(waitingTaskOf(moving, { id: 'u_octocat' })).toEqual({ by: 'u_octocat', task: onboardingTask(moving), from: 'https://fluencypal.com/', at: NOW.toISOString() });
    const fresh = onboardingOf({ about: 'A bakery' }, 'Octocat', NOW);
    if (typeof fresh === 'string') throw new Error(fresh);
    expect(waitingTaskOf(fresh, { id: 'u_octocat' })).toMatchObject({ by: 'u_octocat', from: null, task: expect.stringContaining('A bakery') as string });
  });
});
