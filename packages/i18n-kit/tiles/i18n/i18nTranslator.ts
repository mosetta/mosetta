import { Errors } from '@mosetta/core';
import type { IProviderScope } from '@mosetta/react/editor';
import { I18nSelectionMovedError, I18nTranslateError } from './errors';
import { I18nCatalog } from './i18nCommon';
import type { II18nSettings, TByLanguage } from './i18nCommon';
import { I18nEditorModel } from './i18nEditorModel';
import type { II18nWorkItem, ITranslateContext, TMetaWord } from './i18nEditorModel';

export const TRANSLATE_PATH = '/__mosetta__/translate';
const SERVICES_PATH = '/__mosetta__/services';
const PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const ACTION_RE = /^([a-z][A-Za-z0-9-]*(?:\/[a-z][A-Za-z0-9-]*)*)\.([A-Za-z][A-Za-z0-9_]{0,63})$/;

interface ITranslateItem {
  readonly id: string;
  readonly text: string;
  readonly role?: string;
}

interface ITranslateResponse {
  readonly items: readonly { readonly id: string; readonly text: string }[];
}

interface IServiceWithWorkbench {
  readonly brand?: unknown;
  readonly version?: unknown;
  readonly workbench?: { readonly translate?: unknown };
}

interface ITranslateErrorBody extends Partial<ITranslateResponse> {
  readonly error?: { readonly code?: string; readonly message?: string };
}

export interface ITranslateBatchOptions {
  readonly route: string;
  readonly from: string;
  readonly to: string;
  readonly work: readonly II18nWorkItem[];
  readonly context: ITranslateContext;
}

export interface ITranslateProgress {
  readonly done: number;
  readonly of: number;
}

export interface ITranslateScopeOptions {
  readonly scope: IProviderScope;
  readonly langs: readonly string[];
  readonly updateValues: (values: Record<string, TByLanguage>) => void;
  readonly onProgress?: (progress: ITranslateProgress) => void;
}

function routeFromService(service: IServiceWithWorkbench): string | null {
  const brand = typeof service?.brand === 'string' ? service.brand : '';
  const version = typeof service?.version === 'string' ? service.version : '';
  const action = typeof service?.workbench?.translate === 'string'
    ? ACTION_RE.exec(service.workbench.translate)
    : null;
  if (!action || !PACKAGE_RE.test(brand) || !VERSION_RE.test(version)) return null;
  const tileId = `${brand}@${version}/${action[1]}/server`;
  return `/api/server-action/${tileId}/${action[2]}`;
}

function extractTranslatedItems(items: readonly unknown[], count: number): string[] {
  const out: string[] = new Array<string>(count).fill('');
  for (const raw of items) {
    const item = raw as { id?: unknown; text?: unknown };
    const at = Number(item.id);
    if (Number.isInteger(at) && at >= 0 && at < out.length && typeof item.text === 'string') {
      out[at] = item.text;
    }
  }
  return out;
}

/**
 * Client and runner for translating an i18n block's scope through the host's translation service.
 */
export class I18nTranslator {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  /** Discovers a connected workbench translate service, falling back to the local dev route. */
  async resolveRoute(): Promise<string> {
    try {
      const response = await this.fetchImpl(SERVICES_PATH, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      if (response.ok) {
        const body = (await response.json().catch(() => null)) as { services?: unknown } | null;
        const services = Array.isArray(body?.services)
          ? (body.services as readonly IServiceWithWorkbench[])
          : [];
        for (const service of services) {
          const route = routeFromService(service);
          if (route) return route;
        }
      }
    } catch {
      // fallback: fall back to the host's local dev translator endpoint when no service palette is connected
    }
    return TRANSLATE_PATH;
  }

  /** Sends one batch of items to the translation endpoint and returns positional translated strings. */
  async translateBatch({ route, from, to, work, context }: ITranslateBatchOptions): Promise<string[]> {
    const items: ITranslateItem[] = work.map(({ text, role }, i) => ({
      id: String(i),
      text,
      ...(role ? { role } : {}),
    }));
    let response: Response;
    try {
      response = await this.fetchImpl(route, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from, to, items, context }),
      });
    } catch (caught) {
      const error = Errors.toError(caught);
      throw new I18nTranslateError({ message: error.message, parentError: error });
    }
    const body = (await response.json().catch(() => null)) as ITranslateErrorBody | null;
    if (!response.ok || !body || !Array.isArray(body.items)) {
      throw new I18nTranslateError({
        message: body?.error?.message ?? body?.error?.code ?? `translate: ${response.status}`,
        status: response.status,
      });
    }
    return extractTranslatedItems(body.items, work.length);
  }

  /** Binds scope texts, runs pooled translation batches, and writes non-conflicting results back. */
  async translateScope({ scope, langs, updateValues, onProgress }: ITranslateScopeOptions): Promise<string> {
    const node = scope.node();
    const linked = await scope.bindScope();
    const settings = scope.settings() as unknown as II18nSettings;
    const outline = scope.outline();
    const ordered = outline.length > 0 ? outline : scope.usedKeys().map((key) => ({ key, role: '' }));
    const pageNow = scope.page();
    const context = I18nEditorModel.contextOf(pageNow, settings.instructions);
    const jobs = I18nEditorModel.buildJobs({ settings, ordered, page: pageNow, langs });
    const route = jobs.length > 0 ? await this.resolveRoute() : TRANSLATE_PATH;

    const filled: Record<string, Record<string, string>> = {};
    const words: Record<string, Partial<Record<TMetaWord, string>>> = {};
    let translated = 0;
    let finished = 0;

    onProgress?.({ done: 0, of: jobs.length });
    const failures = await I18nCatalog.pooled(jobs, I18nEditorModel.CONCURRENCY, async ({ lang, batch }) => {
      try {
        const texts = await this.translateBatch({ route, from: settings.defaultLanguage, to: lang, work: batch, context });
        batch.forEach(({ target }, i) => {
          if (!texts[i]?.trim()) return;
          if ('key' in target) filled[target.key] = { ...filled[target.key], [lang]: texts[i] };
          else words[lang] = { ...words[lang], [target.word]: texts[i] };
          translated += 1;
        });
      } finally {
        finished += 1;
        onProgress?.({ done: finished, of: jobs.length });
      }
    });

    if (scope.node() !== node) throw new I18nSelectionMovedError();

    const latest = scope.settings() as unknown as II18nSettings;
    if (Object.keys(filled).length > 0) {
      updateValues(I18nEditorModel.mergeValues(latest, filled));
    }
    const pageLatest = scope.page();
    if (pageLatest) {
      const additions = I18nEditorModel.mergeMetaWords(pageLatest, words);
      if (Object.keys(additions).length > 0) pageLatest.setWords(additions);
    }

    return I18nEditorModel.formatSummary({ linked, translated, totalJobs: jobs.length, failures });
  }
}
