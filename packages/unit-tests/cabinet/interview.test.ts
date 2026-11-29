// The questions every move starts with, in order — after them the model asks on.
import { describe, expect, it } from 'vitest';
import { InterviewEngine } from '../../../apps/cabinet/tiles/start/interview';
import { StartAddress } from '../../../apps/cabinet/tiles/start/startAddress';
import { CabinetHelpers } from '../../../apps/cabinet/tiles/projects/cabinetModel';
import { CabinetError } from '../../../apps/cabinet/tiles/projects/cabinetErrors';
import { SecretsPolicy, SiteSecretsClient } from '../../../apps/cabinet/tiles/site/secretsClient';
import { AppError } from '@mosetta/core';
import type { IPick } from '../../../apps/cabinet/tiles/start/interview';

const pick = (id: string, option: number | null, answer = `#${option}`): IPick => ({ id, question: id, answer, option });
const english = [pick('language', 0, 'English'), pick('role', 0, 'A developer')];

describe('the interview\'s first questions', () => {
  it('the language first, then who the person is — in the browser\'s language until one is picked', () => {
    expect(InterviewEngine.fixedQuestion([], 'ru')).toEqual(InterviewEngine.fixed('language', 'ru'));
    expect(InterviewEngine.fixedQuestion([], 'ru')?.question).toBe('На каком языке поговорим?');
    expect(InterviewEngine.fixedQuestion([pick('language', 1, 'Русский')], 'ru')?.id).toBe('role');
    expect(InterviewEngine.languageOf([pick('language', 1, 'Русский')])).toEqual({ lang: 'ru', name: 'Russian' });
    expect(InterviewEngine.languageOf([pick('language', null, 'Deutsch')]), 'another language: the page in English, the model in theirs').toEqual({ lang: 'en', name: 'Deutsch' });
    expect(InterviewEngine.roleOf([pick('role', 3)])).toBe('owner');
    expect(InterviewEngine.roleOf([pick('role', null, 'a teacher')])).toBe('a teacher');
  });

  it('a site to move: where it is, what comes over — then the model', () => {
    const moving = [...english, pick('has-site', 0)];
    expect(InterviewEngine.fixedQuestion(moving, 'en')?.id).toBe('where');
    const where = [...moving, pick('where', null, 'andy-web.dev')];
    expect(InterviewEngine.fixedQuestion(where, 'en')?.id).toBe('scope');
    expect(InterviewEngine.addressOf(where)).toBe('andy-web.dev');
    const done = [...where, pick('scope', 0)];
    expect(InterviewEngine.fixedQuestion(done, 'en')).toBeNull();
    expect(InterviewEngine.scopeOf(done)).toBe('whole');
  });

  it('with the platform\'s GitHub app: where the code is, right after the address — not for somebody who just needs a site', () => {
    const where = [...english, pick('has-site', 0), pick('where', null, 'andy-web.dev')];
    const code = InterviewEngine.fixedQuestion(where, 'en', true);
    expect(code?.id).toBe('code');
    expect(code?.connect).toBe('github');
    expect(InterviewEngine.fixedQuestion([...where, pick('code', null, 'GitHub connected')], 'en', true)?.id).toBe('scope');
    const owner = [pick('language', 0), pick('role', 3), pick('has-site', 0), pick('where', null, 'a.dev')];
    expect(InterviewEngine.fixedQuestion(owner, 'en', true)?.id).toBe('scope');
  });

  it('a new site: what kind — then the model', () => {
    const fresh = [...english, pick('has-site', 1)];
    expect(InterviewEngine.fixedQuestion(fresh, 'en', true)?.id).toBe('kind');
    expect(InterviewEngine.addressOf(fresh)).toBeNull();
    expect(InterviewEngine.fixedQuestion([...fresh, pick('kind', 3)], 'en')).toBeNull();
  });

  it('the repositories: the one named like the site first, the rest as GitHub listed them', () => {
    const repo = (fullName: string) => ({ fullName, installationId: 1, private: true, description: null, defaultBranch: 'main' });
    const listed = [repo('JohnSutray/dotfiles'), repo('JohnSutray/andy-web-old'), repo('JohnSutray/andy-web.dev'), repo('mosetta/mosetta')];
    expect(InterviewEngine.rankRepositories(listed, 'https://www.andy-web.dev/').map((r) => r.fullName)).toEqual(['JohnSutray/andy-web.dev', 'JohnSutray/andy-web-old', 'JohnSutray/dotfiles', 'mosetta/mosetta']);
    expect(InterviewEngine.rankRepositories(listed, null).map((r) => r.fullName), 'no address: as listed').toEqual(listed.map((r) => r.fullName));
  });

  it('a showcase answers what it already says: a shop has no site yet and is a shop; a blog keeps the site and adds a section', () => {
    expect(InterviewEngine.presetOf('shop')).toBe('shop');
    expect(InterviewEngine.presetOf('rocket')).toBeNull();
    expect(InterviewEngine.presetAnswer('shop', 'has-site', 'ru')).toEqual({ value: 'Нет, начинаю новый', option: 1 });
    expect(InterviewEngine.presetAnswer('shop', 'kind', 'ru')).toEqual({ value: 'Интернет-магазин', option: null });
    expect(InterviewEngine.presetAnswer('landing', 'kind', 'en')).toEqual({ value: 'A landing page for a product', option: 4 });
    expect(InterviewEngine.presetAnswer('blog', 'has-site', 'en')).toEqual({ value: 'Yes, I want to move it here', option: 0 });
    expect(InterviewEngine.presetAnswer('blog', 'scope', 'en')?.option).toBe(4);
    expect(InterviewEngine.scopeOf([pick('scope', 4, 'Keep it, add a section beside it (a blog, a help center)')])).toBe('section');
    expect(InterviewEngine.presetAnswer('move', 'scope', 'en'), 'moving a site: what comes over is the person\'s to say').toBeNull();
    expect(InterviewEngine.presetAnswer('blog', 'where', 'en'), 'the address is never answered for them').toBeNull();
  });

  it('a wish answers for the person what it already says; what it does not say is asked', () => {
    const blog = { language: 'Russian', hasSite: true, address: 'fluencypal.com', section: true, kind: 'блог' };
    expect(InterviewEngine.wishAnswer(blog, 'language', 'en')).toEqual({ value: 'Русский', option: 1 });
    expect(InterviewEngine.languageOf([pick('language', 1, 'Русский')])?.lang).toBe('ru');
    expect(InterviewEngine.wishAnswer(blog, 'has-site', 'ru')).toEqual({ value: 'Да, хочу перенести его сюда', option: 0 });
    expect(InterviewEngine.wishAnswer(blog, 'where', 'ru')).toEqual({ value: 'fluencypal.com', option: null });
    expect(InterviewEngine.wishAnswer(blog, 'scope', 'ru')?.option).toBe(4);
    expect(InterviewEngine.wishAnswer(blog, 'role', 'ru'), 'who they are is always asked').toBeNull();
    const vague = { language: 'German', hasSite: null, address: null, section: false, kind: null };
    expect(InterviewEngine.wishAnswer(vague, 'language', 'en')).toEqual({ value: 'German', option: null });
    expect(InterviewEngine.wishAnswer(vague, 'has-site', 'en')).toBeNull();
    expect(InterviewEngine.wishAnswer(vague, 'scope', 'en')).toBeNull();
  });

  it('exposes InterviewEngine, StartAddress, CabinetHelpers, SiteSecretsClient, and CabinetError (AppError)', async () => {
    expect(InterviewEngine.fixedQuestion([], 'en')?.id).toBe('language');
    expect(StartAddress.fromInput('https://www.FluencyPal.com/en')).toBe('fluencypal');
    expect(CabinetHelpers.settingsPath({ subdomain: 'shop' }, 'secrets')).toBe('/sites/shop/secrets');
    expect(SecretsPolicy.buildScope('shop', 'booking')).toBe('/shop/booking');
    expect(SecretsPolicy.validateName('bad-name')).toContain('D1_TOKEN');

    const failingFetch = () => Promise.resolve(new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'owner only' } }), { status: 403 }));
    const client = new SiteSecretsClient('shop', failingFetch);
    try {
      await client.list();
      expect.unreachable('should throw CabinetError');
    } catch (caught) {
      expect(caught).toBeInstanceOf(CabinetError);
      expect(AppError.isAppError<CabinetError>(caught, 'CABINET_ERROR')).toBe(true);
      if (AppError.isAppError<CabinetError>(caught, 'CABINET_ERROR')) {
        expect(caught.status).toBe(403);
        expect(caught.message).toBe('owner only');
      }
    }
  });
});

