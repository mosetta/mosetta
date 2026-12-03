import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { TRANSLATE_PATH } from '@mosetta/content/i18n';
import type { IProviderScope } from '@mosetta/react';
import { I18nError, I18nSelectionMovedError, I18nTranslateError } from '../tiles/i18n/errors';
import type { II18nSettings, TByLanguage } from '../tiles/i18n/i18nCommon';
import { I18nEditorModel } from '../tiles/i18n/i18nEditorModel';
import type { TPageHandle } from '../tiles/i18n/i18nEditorModel';
import { I18nTranslator } from '../tiles/i18n/i18nTranslator';

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function makePage(meta: TPageHandle['meta'], onWords?: (byLang: Readonly<Record<string, unknown>>) => void): TPageHandle {
  return {
    meta,
    setWords: (byLang) => onWords?.(byLang),
  };
}

describe('I18nEditorModel', () => {
  const settings: II18nSettings = {
    defaultLanguage: 'en',
    values: {
      hero: { en: 'Welcome', de: 'Willkommen' },
      cta: { en: 'Start now' },
    },
    instructions: 'Keep brand names in English.',
  };

  it('tracks missing page meta and block texts per language and uniquely across languages', () => {
    const page = makePage({
      title: 'Home',
      description: 'Main page',
      i18n: { de: { title: 'Startseite' } },
    });
    expect(I18nEditorModel.metaMissingIn(page, 'de')).toEqual(['description']);
    expect(I18nEditorModel.metaMissingIn(page, 'fr')).toEqual(['title', 'description']);

    const summary = I18nEditorModel.missingByLanguage({
      settings,
      keys: ['hero', 'cta'],
      page,
      langs: ['de', 'fr'],
    });
    expect(summary.byLang).toEqual({ de: 2, fr: 4 });
    expect(summary.texts).toBe(4);
  });

  it('builds translation context, sliced jobs, and untranslated rows', () => {
    const page = makePage({ title: 'Blog', description: 'Notes' });
    expect(I18nEditorModel.contextOf(page, '  Be concise  ')).toEqual({
      page: 'Title: Blog\nDescription: Notes',
      instructions: 'Be concise',
    });

    const jobs = I18nEditorModel.buildJobs({
      settings,
      ordered: [{ key: 'hero', role: 'heading' }, { key: 'cta', role: 'button' }],
      page,
      langs: ['fr'],
      batchSize: 2,
    });
    expect(jobs).toHaveLength(2);
    expect(jobs[0].batch).toHaveLength(2);
    expect(jobs[1].batch).toHaveLength(2);

    const untranslated = I18nEditorModel.collectUntranslated({
      draft: settings,
      outline: [{ key: 'cta', role: 'button', nodes: ['n1'] }],
      page,
      targets: ['de', 'fr'],
    });
    expect(untranslated.map((item) => item.key)).toEqual(['cta', 'meta:title', 'meta:description']);
    expect(untranslated[0].nodes).toEqual(['n1']);
  });

  it('merges values and meta words without overwriting concurrent author edits', () => {
    const latest: II18nSettings = {
      defaultLanguage: 'en',
      values: {
        hero: { en: 'Welcome', fr: 'Author typed this' },
        cta: { en: 'Start now' },
      },
    };
    const merged = I18nEditorModel.mergeValues(latest, {
      hero: { fr: 'Machine translation', de: 'Willkommen' },
      cta: { fr: 'Commencer' },
    });
    expect(merged.hero).toEqual({ en: 'Welcome', fr: 'Author typed this', de: 'Willkommen' });
    expect(merged.cta).toEqual({ en: 'Start now', fr: 'Commencer' });

    const page = makePage({ title: 'Home', description: 'Desc', i18n: { fr: { title: 'Accueil' } } });
    const metaAdditions = I18nEditorModel.mergeMetaWords(page, {
      fr: { title: 'Overwrite attempt', description: 'Description FR' },
    });
    expect(metaAdditions).toEqual({ fr: { description: 'Description FR' } });
  });

  it('orders grid languages and formats compact flag rows & summaries', () => {
    expect(I18nEditorModel.orderedGridLanguages('en', ['de', 'en', 'fr'])).toEqual(['en', 'de', 'fr']);
    expect(I18nEditorModel.formatFlags(['en', 'de', 'fr', 'es', 'it', 'ja'])).toBe('🇬🇧 🇩🇪 🇫🇷 🇪🇸 +2');
    expect(I18nEditorModel.formatSummary({ linked: 2, translated: 5, totalJobs: 1, failures: [] })).toBe('2 linked, 5 translated');
    expect(I18nEditorModel.formatSummary({
      linked: 0,
      translated: 1,
      totalJobs: 2,
      failures: [new I18nTranslateError({ message: 'rate limited', status: 429 })],
    })).toBe('1 translated; 1 of 2 requests failed (rate limited) — Translate again fills the rest');
  });
});

describe('I18nTranslator', () => {
  it('resolves a connected workbench translate service or falls back to local dev path', async () => {
    const withScopedService = new I18nTranslator(() => Promise.resolve(new Response(JSON.stringify({
      services: [
        { brand: 'INVALID', version: '1.0.0', workbench: { translate: 'ai.translate' } },
        { brand: '@mosetta/ai', version: '1.2.3', workbench: { translate: 'translator.runBatch' } },
      ],
    }), { status: 200 })));
    expect(await withScopedService.resolveRoute())
      .toBe('/api/server-action/@mosetta/ai@1.2.3/translator/server/runBatch');

    const withUnscopedService = new I18nTranslator(() => Promise.resolve(new Response(JSON.stringify({
      services: [
        { brand: 'mosetta-ai', version: '1.2.3', workbench: { translate: 'nested-tile/translator.runBatch' } },
      ],
    }), { status: 200 })));
    expect(await withUnscopedService.resolveRoute())
      .toBe('/api/server-action/mosetta-ai@1.2.3/nested-tile/translator/server/runBatch');

    const failing = new I18nTranslator(() => Promise.reject(new Error('offline')));
    expect(await failing.resolveRoute()).toBe(TRANSLATE_PATH);
  });

  it('throws I18nTranslateError (AppError subclass) on HTTP errors and network failures', async () => {
    const httpErr = new I18nTranslator(() => Promise.resolve(new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })));
    let caught: unknown;
    try {
      await httpErr.translateBatch({ route: TRANSLATE_PATH, from: 'en', to: 'de', work: [{ target: { key: 'k' }, text: 'Hi' }], context: {} });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(I18nError);
    expect(AppError.isAppError<I18nTranslateError>(caught, 'I18N_TRANSLATE_FAILED')).toBe(true);
    expect((caught as I18nTranslateError).status).toBe(401);

    const netErr = new I18nTranslator(() => Promise.reject(new Error('dns')));
    let netCaught: unknown;
    try {
      await netErr.translateBatch({ route: TRANSLATE_PATH, from: 'en', to: 'de', work: [{ target: { key: 'k' }, text: 'Hi' }], context: {} });
    } catch (error) {
      netCaught = error;
    }
    expect(AppError.isAppError<I18nTranslateError>(netCaught, 'I18N_TRANSLATE_FAILED')).toBe(true);
    expect((netCaught as I18nTranslateError).parentError?.message).toBe('dns');
  });

  it('orchestrates translateScope, writes non-conflicting values & meta, and detects moved selection', async () => {
    let currentNode = 'i18n-node';
    const writtenValues: Record<string, TByLanguage>[] = [];
    const writtenMeta: Readonly<Record<string, unknown>>[] = [];
    const scopeSettings: II18nSettings = { defaultLanguage: 'en', values: { greeting: { en: 'Hello' } } };
    const page = makePage({ title: 'Home' }, (words) => writtenMeta.push(words));

    const scope: IProviderScope = {
      bindScope: () => Promise.resolve(1),
      usedKeys: () => ['greeting'],
      settings: () => scopeSettings as unknown as Record<string, unknown>,
      node: () => currentNode,
      outline: () => [{ key: 'greeting', role: 'heading', nodes: ['h1'] }],
      page: () => page,
      subscribe: () => () => undefined,
      hover: () => undefined,
    };

    const translator = new I18nTranslator((url) => {
      if (requestUrl(url) === '/__mosetta__/services') return Promise.resolve(new Response(JSON.stringify({ services: [] }), { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({ items: [{ id: '0', text: 'Startseite' }, { id: '1', text: 'Hallo' }] }), { status: 200 }));
    });

    const summary = await translator.translateScope({
      scope,
      langs: ['de'],
      updateValues: (values) => writtenValues.push(values),
    });
    expect(summary).toBe('1 linked, 2 translated');
    expect(writtenValues).toEqual([{ greeting: { en: 'Hello', de: 'Hallo' } }]);
    expect(writtenMeta).toEqual([{ de: { title: 'Startseite' } }]);

    // If selection moves mid-translation, throws I18nSelectionMovedError and writes nothing
    const movedTranslator = new I18nTranslator((url) => {
      if (requestUrl(url) === '/__mosetta__/services') return Promise.resolve(new Response(JSON.stringify({ services: [] }), { status: 200 }));
      currentNode = 'another-node';
      return Promise.resolve(new Response(JSON.stringify({ items: [{ id: '0', text: 'x' }, { id: '1', text: 'y' }] }), { status: 200 }));
    });

    let movedError: unknown;
    try {
      await movedTranslator.translateScope({ scope, langs: ['de'], updateValues: () => undefined });
    } catch (error) {
      movedError = error;
    }
    expect(movedError).toBeInstanceOf(I18nSelectionMovedError);
    expect(AppError.isAppError<I18nSelectionMovedError>(movedError, 'I18N_SELECTION_MOVED')).toBe(true);
  });
});
