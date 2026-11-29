import type { FormEvent, KeyboardEvent, ReactElement, RefObject } from 'react';
import type { ITelemetrySuggestion } from '../../src/telemetry/telemetryAutocomplete';
import { QuerySuggestionsListbox } from './queryBarHeader';
import { TimeRangeChips } from './queryBarTimeRangeChips';

export interface IQueryBarFormState {
  readonly draft: string;
  readonly placeholder: string;
  readonly periodLabel: string;
  readonly isPinned: boolean;
  readonly isLoading: boolean;
  readonly isParsedOk: boolean;
  readonly parseError: string | null;
  readonly showSyntaxError: boolean;
  readonly copied: boolean;
  readonly focused: boolean;
  readonly activeIdx: number;
  readonly activeTimeRange: string;
  readonly recentsCount: number;
  readonly suggestions: readonly ITelemetrySuggestion[];
}

export interface IQueryBarFormActions {
  readonly onDraftChange: (value: string) => void;
  readonly onFocusChange: (focused: boolean) => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  readonly onSubmit: (e: FormEvent) => void;
  readonly onPinPeriod: () => void;
  readonly onClear: () => void;
  readonly onShare: () => void;
  readonly onSelectSuggestion: (insert: string) => void;
  readonly onApplyQuery: (nextQuery: string) => void;
  readonly onOpenRecents: () => void;
}

export interface IQueryBarFormProps {
  readonly state: IQueryBarFormState;
  readonly actions: IQueryBarFormActions;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly listRef: RefObject<HTMLDivElement | null>;
}

export type TQueryBarKeyAction = { readonly kind: 'move'; readonly nextIdx: number }
  | { readonly kind: 'apply'; readonly insert: string }
  | { readonly kind: 'close' }
  | null;

export function resolveQueryBarKeyAction(options: {
  readonly key: string;
  readonly activeIdx: number;
  readonly suggestions: readonly ITelemetrySuggestion[];
  readonly isParsedOk: boolean;
}): TQueryBarKeyAction {
  const { key, activeIdx, suggestions, isParsedOk } = options;
  if (key === 'ArrowDown') {
    return { kind: 'move', nextIdx: activeIdx < 0 ? 0 : (activeIdx + 1) % suggestions.length };
  }
  if (key === 'ArrowUp') {
    return { kind: 'move', nextIdx: activeIdx <= 0 ? suggestions.length - 1 : activeIdx - 1 };
  }
  if (key === 'Tab') {
    const target = suggestions[activeIdx >= 0 ? activeIdx : 0];
    return target ? { kind: 'apply', insert: target.insert } : null;
  }
  if (key === 'Enter') {
    const idx = activeIdx >= 0 ? activeIdx : (!isParsedOk ? 0 : -1);
    return idx >= 0 && suggestions[idx] ? { kind: 'apply', insert: suggestions[idx].insert } : null;
  }
  if (key === 'Escape') return { kind: 'close' };
  return null;
}

function QueryBarRow({ state, actions, inputRef, listRef }: IQueryBarFormProps): ReactElement {
  const inputClass = `tel-bar__input${state.showSyntaxError ? ' tel-bar__input--invalid' : ''}${state.isLoading ? ' tel-bar__input--loading' : ''}`;

  return (
    <div className="tel-bar__row">
      <button type="button"
              className={`tel-bar__period${state.isPinned ? ' tel-bar__period--pinned' : ''}`}
              data-test-id="telemetry-query-period"
              title={state.isPinned ? 'Pinned exact UTC time range' : 'Click to replace relative time with this exact pinned range'}
              onClick={actions.onPinPeriod}>
        <span className="tel-bar__period-dot"
              aria-hidden="true" />
        <span>{state.periodLabel}</span>
      </button>
      <div className="tel-bar__input-wrap">
        <input ref={inputRef}
               className={inputClass}
               aria-label="Telemetry query"
               autoComplete="off"
               data-test-id="telemetry-query-input"
               placeholder={state.placeholder}
               value={state.draft}
               onFocus={() => actions.onFocusChange(true)}
               onBlur={() => actions.onFocusChange(false)}
               onKeyDown={actions.onKeyDown}
               onChange={(e) => {
                 actions.onDraftChange(e.target.value);
                 actions.onFocusChange(true);
               }} />
        {state.isLoading ? (
          <span className="tel-spinner"
                role="status"
                aria-label="Running query"
                data-test-id="telemetry-query-spinner" />
        ) : null}
        {state.focused ? (
          <QuerySuggestionsListbox listRef={listRef}
                                   suggestions={state.suggestions}
                                   activeIdx={state.activeIdx}
                                   onSelect={actions.onSelectSuggestion} />
        ) : null}
      </div>
      <button type="submit"
              className="tel-btn tel-btn--active"
              data-test-id="telemetry-query-run"
              disabled={!state.isParsedOk}>
        Run
      </button>
      {state.draft ? (
        <button type="button"
                className="tel-btn"
                data-test-id="telemetry-query-clear"
                onClick={actions.onClear}>
          Clear
        </button>
      ) : null}
      <button type="button"
              className={`tel-btn${state.copied ? ' tel-btn--copied' : ''}`}
              data-test-id="telemetry-query-share"
              title="Copy shareable link to this telemetry query"
              onClick={actions.onShare}>
        {state.copied ? 'Copied!' : 'Share'}
      </button>
    </div>
  );
}

export function QueryBarForm({ state, actions, inputRef, listRef }: IQueryBarFormProps): ReactElement {
  return (
    <form className="tel-bar"
          onSubmit={actions.onSubmit}>
      <QueryBarRow state={state}
                   actions={actions}
                   inputRef={inputRef}
                   listRef={listRef} />
      {state.showSyntaxError && state.parseError ? (
        <div className="tel-bar__error"
             data-test-id="telemetry-query-error">
          {state.parseError}
        </div>
      ) : null}
      <TimeRangeChips draft={state.draft}
                      activeTimeRange={state.activeTimeRange}
                      onApplyQuery={actions.onApplyQuery} />
      <div className="tel-bar__foot">
        <button type="button"
                className="tel-btn tel-btn--sm"
                data-test-id="telemetry-recents-open"
                onClick={actions.onOpenRecents}>
          {state.recentsCount > 0 ? `Recents (${state.recentsCount})` : 'Recents'}
        </button>
      </div>
    </form>
  );
}
