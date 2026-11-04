// The questions every move starts with, in order — after them the model asks on.
import { describe, expect, it } from 'vitest';
import { addressOf, fixed, fixedQuestion, languageOf, roleOf, scopeOf } from '../../../apps/cabinet/tiles/start/interview';
import type { IPick } from '../../../apps/cabinet/tiles/start/interview';

const pick = (id: string, option: number | null, answer = `#${option}`): IPick => ({ id, question: id, answer, option });
const english = [pick('language', 0, 'English'), pick('role', 0, 'A developer')];

describe('the interview\'s first questions', () => {
  it('the language first, then who the person is — in the browser\'s language until one is picked', () => {
    expect(fixedQuestion([], 'ru')).toEqual(fixed('language', 'ru'));
    expect(fixedQuestion([], 'ru')?.question).toBe('На каком языке поговорим?');
    expect(fixedQuestion([pick('language', 1, 'Русский')], 'ru')?.id).toBe('role');
    expect(languageOf([pick('language', 1, 'Русский')])).toEqual({ lang: 'ru', name: 'Russian' });
    expect(languageOf([pick('language', null, 'Deutsch')]), 'another language: the page in English, the model in theirs').toEqual({ lang: 'en', name: 'Deutsch' });
    expect(roleOf([pick('role', 3)])).toBe('owner');
    expect(roleOf([pick('role', null, 'a teacher')])).toBe('a teacher');
  });

  it('a site to move: where it is, what comes over — then the model', () => {
    const moving = [...english, pick('has-site', 0)];
    expect(fixedQuestion(moving, 'en')?.id).toBe('where');
    const where = [...moving, pick('where', null, 'andy-web.dev')];
    expect(fixedQuestion(where, 'en')?.id).toBe('scope');
    expect(addressOf(where)).toBe('andy-web.dev');
    const done = [...where, pick('scope', 0)];
    expect(fixedQuestion(done, 'en')).toBeNull();
    expect(scopeOf(done)).toBe('whole');
  });

  it('with the platform\'s GitHub app: where the code is, right after the address — not for somebody who just needs a site', () => {
    const where = [...english, pick('has-site', 0), pick('where', null, 'andy-web.dev')];
    const code = fixedQuestion(where, 'en', true);
    expect(code?.id).toBe('code');
    expect(code?.connect).toBe('github');
    expect(fixedQuestion([...where, pick('code', null, 'GitHub connected')], 'en', true)?.id).toBe('scope');
    const owner = [pick('language', 0), pick('role', 3), pick('has-site', 0), pick('where', null, 'a.dev')];
    expect(fixedQuestion(owner, 'en', true)?.id).toBe('scope');
  });

  it('a new site: what kind — then the model', () => {
    const fresh = [...english, pick('has-site', 1)];
    expect(fixedQuestion(fresh, 'en', true)?.id).toBe('kind');
    expect(addressOf(fresh)).toBeNull();
    expect(fixedQuestion([...fresh, pick('kind', 3)], 'en')).toBeNull();
  });
});
