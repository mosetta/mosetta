// The questions every move starts with, in order — after them the model asks on.
import { describe, expect, it } from 'vitest';
import { addressOf, CODE, fixedQuestion, HAS_SITE, KIND, SCOPE, WHERE } from '../../../apps/cabinet/tiles/start/interview';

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

  it('with the platform\'s GitHub app: where the code is, right after the address', () => {
    const where = said([HAS_SITE.question, HAS_SITE.options[0]], [WHERE.question, 'andy-web.dev']);
    expect(fixedQuestion(where, true)).toBe(CODE);
    expect(CODE.connect).toBe('github');
    const code = [...where, ...said([CODE.question, 'I connected GitHub'])];
    expect(fixedQuestion(code, true)).toBe(SCOPE);
    expect(fixedQuestion([...code, ...said([SCOPE.question, 'The whole site'])], true)).toBeNull();
    expect(fixedQuestion(said([HAS_SITE.question, HAS_SITE.options[1]]), true), 'a new site has no code to read').toBe(KIND);
  });

  it('a new site: what kind — then the model', () => {
    const fresh = said([HAS_SITE.question, HAS_SITE.options[1]]);
    expect(fixedQuestion(fresh)).toBe(KIND);
    expect(addressOf(fresh)).toBeNull();
    expect(fixedQuestion([...fresh, ...said([KIND.question, 'A blog'])])).toBeNull();
  });
});
