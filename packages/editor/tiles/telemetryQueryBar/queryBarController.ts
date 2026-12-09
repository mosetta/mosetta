import {
  TelemetryQueryEvaluator,
  TelemetryQueryParser,
  TelemetryTimeRangeParser,
} from '@mosetta/telemetry/query';
import { TelemetrySchemaValidator, type IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QueryAutocompleteEngine, type ITelemetrySuggestion } from '../../src/telemetry/telemetryAutocomplete';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { TelemetryFormat } from '../../src/telemetry/telemetryFormat';
import { PREVIEW_TELEMETRY_CATALOG } from '../../src/telemetry/telemetryPreviewData';
import type { IRecentTelemetryQuery, RecentQueriesStore } from '../../src/telemetry/telemetryRecents';
import { TelemetryStateStore, telemetryStateStore, type TTelemetrySection } from '../../src/telemetry/telemetryState';
import { resolveQueryBarKeyAction, type IQueryBarFormActions } from './queryBarForm';
import { telemetryQueryRunEvent } from './telemetryQueryBar.events';

const AUTOCOMPLETE = new QueryAutocompleteEngine();

export type TQueryBarRouter = { readonly active?: boolean; navigate(href: string): unknown } | null;

/** Non-React helpers for tab resolution, telemetry query emission, period pinning, and navigation. */
export class QueryBarController {
  static resolveActiveTab(override: TTelemetrySection | undefined, pathname: string): TTelemetrySection {
    if (override) return override;
    if (pathname.endsWith('/events')) return 'events';
    if (pathname.endsWith('/metrics')) return 'metrics';
    if (pathname.endsWith('/catalog')) return 'catalog';
    return 'pipeline';
  }

  static emitQueryRun(options: {
    readonly client: TelemetryClient;
    readonly activeTab: TTelemetrySection;
    readonly pathname: string;
    readonly query: string;
    readonly hasPipe: boolean;
  }): void {
    const validated = TelemetrySchemaValidator.validateEventAttrs(telemetryQueryRunEvent.schema, {
      tab: options.activeTab,
      timeRange: TelemetryTimeRangeParser.extractQueryTimeRange(options.query) ?? '1h',
      hasPipe: options.hasPipe,
    });
    void options.client.emitEvent({
      name: telemetryQueryRunEvent.name,
      stage: telemetryQueryRunEvent.stage,
      kind: telemetryQueryRunEvent.kind,
      tileBrand: '@mosetta/editor',
      tileName: 'telemetryQueryBar',
      route: options.pathname,
      attrs: validated.attrs,
    });
  }

  static navigateForQuery(options: {
    readonly nextQuery: string;
    readonly hasPipe: boolean;
    readonly activeTab: TTelemetrySection;
    readonly base: string;
    readonly scopeId: string;
    readonly router: TQueryBarRouter;
  }): void {
    const { nextQuery, hasPipe, activeTab, base, scopeId, router } = options;
    if (hasPipe && activeTab !== 'metrics') {
      const href = TelemetryStateStore.buildPageHref({ base, section: 'metrics', q: nextQuery, scopeId });
      TelemetryStateStore.navigate({ href, router });
      return;
    }
    if (activeTab === 'catalog' && nextQuery.trim()) {
      const href = TelemetryStateStore.buildPageHref({ base, section: 'events', q: nextQuery, scopeId });
      TelemetryStateStore.navigate({ href, router });
      return;
    }
    telemetryStateStore.writeUrlState({ q: nextQuery });
  }

  static pinPeriodQuery(draft: string, periodInfo: { readonly fromMs?: number; readonly toMs?: number }, executedAtMs: number): string {
    const toMs = periodInfo.toMs ?? executedAtMs;
    const fromMs = periodInfo.fromMs ?? (toMs - 14 * 86_400_000);
    return TelemetryTimeRangeParser.pinQueryTimeRange(draft, new Date(fromMs).toISOString(), new Date(toMs).toISOString());
  }

  static formatPeriod(q: string, executedAtMs: number): {
    readonly info: ReturnType<typeof TelemetryQueryEvaluator.describeTimeWindow>;
    readonly label: string;
  } {
    const info = TelemetryQueryEvaluator.describeTimeWindow(q, executedAtMs);
    return { info, label: TelemetryFormat.formatPeriodLabel(info) };
  }

  static parseDraft(draft: string): {
    readonly ok: boolean;
    readonly errorText: string | null;
    readonly activeTimeRange: string;
  } {
    const parsed = TelemetryQueryParser.parse(draft);
    return {
      ok: parsed.ok,
      errorText: parsed.ok ? null : `${parsed.error} (at char ${parsed.offset + 1})`,
      activeTimeRange: TelemetryTimeRangeParser.extractQueryTimeRange(draft) ?? '1h',
    };
  }
}

export function useTelemetryCatalogSchema(endpoint: string | null, preview = false): IProjectTelemetryCatalog | null {
  const [catalog, setCatalog] = useState<IProjectTelemetryCatalog | null>(() => (preview ? PREVIEW_TELEMETRY_CATALOG : null));
  useEffect(() => {
    if (preview || !endpoint) return undefined;
    const ctrl = new AbortController();
    const client = new TelemetryClient(endpoint);
    client.fetchSchema(ctrl.signal)
      .then((data) => {
        setCatalog(data);
      })
      .catch(() => {
        // fallback: autocomplete works with built-in system fields when schema endpoint is unavailable.
      });
    return () => ctrl.abort();
  }, [endpoint, preview]);
  return preview ? PREVIEW_TELEMETRY_CATALOG : catalog;
}

export function useCopiedFlag(): { readonly copied: boolean; readonly triggerCopy: (url: string) => void } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const triggerCopy = useCallback((url: string): void => {
    void TelemetryFormat.copyText(url).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  }, []);

  return { copied, triggerCopy };
}

export function useQueryBarSuggestions(options: {
  readonly draft: string;
  readonly focused: boolean;
  readonly catalog: IProjectTelemetryCatalog | null;
}): {
  readonly suggestions: readonly ITelemetrySuggestion[];
  readonly activeIdx: number;
  readonly setActiveIdx: (idx: number) => void;
  readonly listRef: React.RefObject<HTMLDivElement | null>;
} {
  const { draft, focused, catalog } = options;
  const [activeIdx, setActiveIdx] = useState(-1);
  const listRef = useRef<HTMLDivElement | null>(null);
  const suggestions = useMemo(
    () => (focused ? AUTOCOMPLETE.suggest(draft, catalog, 50) : []),
    [focused, draft, catalog],
  );

  useEffect(() => {
    if (!focused || suggestions.length === 0) {
      setActiveIdx(-1);
      return;
    }
    const exactMatch = suggestions.some((s) => s.insert.trimEnd() === draft.trimEnd());
    setActiveIdx(QueryAutocompleteEngine.isMidToken(draft) && !exactMatch ? 0 : -1);
  }, [draft, focused, suggestions]);

  useEffect(() => {
    if (activeIdx < 0 || !listRef.current) return;
    const el = listRef.current.children[activeIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx]);

  return { suggestions, activeIdx, setActiveIdx, listRef };
}

export interface ICreateQueryBarActionsOptions {
  readonly preview?: boolean;
  readonly endpoint: string;
  readonly activeTab: TTelemetrySection;
  readonly pathname: string;
  readonly base: string;
  readonly scopeId: string;
  readonly router: TQueryBarRouter;
  readonly draft: string;
  readonly q: string;
  readonly executedAtMs: number;
  readonly isParsedOk: boolean;
  readonly periodInfo: { readonly fromMs?: number; readonly toMs?: number };
  readonly focused: boolean;
  readonly activeIdx: number;
  readonly suggestions: readonly ITelemetrySuggestion[];
  readonly recentsStore: RecentQueriesStore;
  readonly inputRef: React.RefObject<HTMLInputElement | null>;
  readonly setDraft: (v: string) => void;
  readonly setFocused: (v: boolean) => void;
  readonly setActiveIdx: (v: number) => void;
  readonly setRecents: (items: IRecentTelemetryQuery[]) => void;
  readonly setRecentsOpen: (v: boolean) => void;
  readonly triggerCopy: (url: string) => void;
}

export function createQueryBarActions(opts: ICreateQueryBarActionsOptions): {
  readonly formActions: IQueryBarFormActions;
  readonly applyAndRun: (nextQuery: string) => void;
} {
  const client = new TelemetryClient(opts.endpoint);

  const runQuery = (nextQuery: string): void => {
    const check = TelemetryQueryParser.parse(nextQuery);
    if (!check.ok) return;
    opts.setFocused(false);
    if (opts.preview) return;
    const hasPipe = Boolean(check.query.aggregate);
    if (nextQuery.trim()) {
      opts.setRecents(opts.recentsStore.record(nextQuery));
      QueryBarController.emitQueryRun({ client, activeTab: opts.activeTab, pathname: opts.pathname, query: nextQuery, hasPipe });
    }
    QueryBarController.navigateForQuery({
      nextQuery,
      hasPipe,
      activeTab: opts.activeTab,
      base: opts.base,
      scopeId: opts.scopeId,
      router: opts.router,
    });
  };

  const applyAndRun = (nextQuery: string): void => {
    opts.setDraft(nextQuery);
    runQuery(nextQuery);
  };

  const applySuggestion = (insert: string): void => {
    opts.setDraft(insert);
    opts.setFocused(true);
    opts.inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (!opts.focused || opts.suggestions.length === 0) return;
    const action = resolveQueryBarKeyAction({
      key: e.key,
      activeIdx: opts.activeIdx,
      suggestions: opts.suggestions,
      isParsedOk: opts.isParsedOk,
    });
    if (!action) return;
    if (action.kind === 'move') {
      e.preventDefault();
      opts.setActiveIdx(action.nextIdx);
    } else if (action.kind === 'apply') {
      e.preventDefault();
      applySuggestion(action.insert);
    } else {
      opts.setFocused(false);
    }
  };

  const formActions: IQueryBarFormActions = {
    onDraftChange: opts.setDraft,
    onFocusChange: opts.setFocused,
    onKeyDown,
    onSubmit: (e: FormEvent): void => {
      e.preventDefault();
      runQuery(opts.draft);
    },
    onPinPeriod: (): void => applyAndRun(QueryBarController.pinPeriodQuery(opts.draft, opts.periodInfo, opts.executedAtMs)),
    onClear: (): void => {
      opts.setDraft('');
      if (!opts.preview) telemetryStateStore.writeUrlState({ q: '' });
    },
    onShare: (): void => {
      if (typeof window === 'undefined') return;
      const queryToShare = opts.isParsedOk ? (opts.draft.trim() || opts.q) : opts.q;
      const rel = TelemetryStateStore.buildPageHref({ base: opts.base, section: opts.activeTab, q: queryToShare, scopeId: opts.scopeId });
      opts.triggerCopy(new URL(rel, window.location.origin).toString());
    },
    onSelectSuggestion: applySuggestion,
    onApplyQuery: applyAndRun,
    onOpenRecents: (): void => {
      opts.setRecents(opts.recentsStore.load());
      opts.setRecentsOpen(true);
    },
  };

  return { formActions, applyAndRun };
}
