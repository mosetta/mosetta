// The questions every move starts with, in order — after them the model asks on.
import { describe, expect, it } from 'vitest';
import { addressOf, fixedQuestion, HAS_SITE, KIND, SCOPE, WHERE } from '../../../apps/cabinet/tiles/start/interview';

const said = (...pairs: [string, string][]) => pairs.map(([question, answer]) => ({ question, answer }));

describe('the interview\'s first questions', () => {
  it('a site to move: where it is, what comes over — then the model', () => {
    expect(fixedQuestion([])).toBe(HAS_SITE);
    const moving = said([HAS_SITE.question, HAS_SITE.options[0]]);
    expect(fixedQuestion(moving)).toBe(WHERE);
    const where = [...moving, ...said([WHERE.question, 'andy-web.dev'])];
    expect(fixedQuestion(where)).toBe(SCOPE);
    expect(addressOf(where)).toBe('andy-web.dev');
    expect(fixedQuestion([...where, ...said([SCOPE.question, 'The whole site'])])).toBeNull();
  });

  it('a new site: what kind — then the model', () => {
    const fresh = said([HAS_SITE.question, HAS_SITE.options[1]]);
    expect(fixedQuestion(fresh)).toBe(KIND);
    expect(addressOf(fresh)).toBeNull();
    expect(fixedQuestion([...fresh, ...said([KIND.question, 'A blog'])])).toBeNull();
  });
});
