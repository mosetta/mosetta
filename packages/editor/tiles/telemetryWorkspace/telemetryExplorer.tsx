/**
 * @ui-surface workbench.telemetry-explorer — MQL query runner and dataset visualization
 * @ui-case workbench.telemetry-explorer.query-dataset — Explorer runs a query, changes visualization, sorts results, and exposes CSV and JSON export
 */
import { QUERY_MAX_LENGTH, TelemetryQueryParser, TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { useMemo, useState, type KeyboardEvent, type ReactElement } from 'react';
import { telemetryStateStore } from '../../src/telemetry/telemetryState';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { QuerySuggestionsListbox } from '../telemetryQueryBar/queryBarHeader';
import { useQueryBarSuggestions, useTelemetryCatalogSchema } from '../telemetryQueryBar/queryBarController';
import { resolveQueryBarKeyAction } from '../telemetryQueryBar/queryBarForm';
import { ExplorerDataset } from './datasetView';
import {
  defaultViz,
  telemetryWindowBounds,
  VIZ_OPTIONS,
  windowOf,
  type TTelemetryViz,
  type TWorkspaceWindow,
} from './telemetryWorkspaceModel';
import { TelemetryWindow } from './telemetryWindow';
import { useMqlBatch } from './useMqlBatch';

const QUERY_PRESETS = [
  { label: 'Traffic', query: '| stats count, errors by time(5m)' },
  { label: 'Page health', query: '| stats count, errors, error_rate by route | sort errors desc | compare prev' },
  { label: 'ServerActions latency', query: 'stage=action | stats p95(duration), p99(duration) by event' },
  { label: 'Example funnel', query: '| funnel (event="request.end") -> (event="checkout.completed")' },
] as const;

export interface IExplorerSavedQuery {
  readonly q: string;
  readonly viz: TTelemetryViz;
  readonly window: TWorkspaceWindow;
}

interface IExplorerQueryFormProps {
  readonly endpoint: string;
  readonly draft: string;
  readonly loading: boolean;
  readonly window: TWorkspaceWindow;
  readonly onDraft: (value: string) => void;
  readonly onRun: (query: string) => void;
  readonly onWindow: (window: TWorkspaceWindow) => void;
}

function ExplorerQueryForm({ endpoint, draft, loading, window, onDraft, onRun, onWindow }: IExplorerQueryFormProps): ReactElement {
  const [focused, setFocused] = useState(false);
  const catalog = useTelemetryCatalogSchema(endpoint);
  const { suggestions, activeIdx, setActiveIdx, listRef } = useQueryBarSuggestions({ draft, focused, catalog });
  const result = TelemetryQueryParser.parse(draft);
  const keyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (!suggestions.length) return;
    const action = resolveQueryBarKeyAction({ key: event.key, activeIdx, suggestions, isParsedOk: result.ok });
    if (!action) return;
    event.preventDefault();
    if (action.kind === 'move') setActiveIdx(action.nextIdx);
    else if (action.kind === 'apply') onDraft(action.insert);
    else setFocused(false);
  };

  return (
    <form className="tel-bar"
          data-test-id="telemetry-explorer-form"
          onSubmit={(event) => {
            event.preventDefault();
            setFocused(false);
            if (result.ok) onRun(draft);
          }}>
      <div className="tel-workspace__toolbar">
        <TelemetryWindow value={window}
                         onChange={(value) => {
                           setFocused(false);
                           onWindow(value);
                         }} />
        <Select value=""
                ariaLabel="Query presets"
                testId="telemetry-explorer-presets"
                placeholder="Query presets"
                options={QUERY_PRESETS.map(({ label, query }) => ({ label, value: query }))}
                onChange={(query) => {
                  setFocused(false); onRun(query);
                }} />
      </div>
      <label id="telemetry-explorer-label"
             htmlFor="telemetry-explorer-query">MQL query</label>
      <div className="tel-bar__input-wrap">
        <input id="telemetry-explorer-query"
               className="tel-bar__input"
               data-test-id="telemetry-explorer-query"
               aria-invalid={!result.ok && !focused}
               aria-autocomplete="list"
               autoComplete="off"
               maxLength={QUERY_MAX_LENGTH}
               value={draft}
               placeholder="event=request.end | stats count by route | compare prev"
               onChange={(event) => onDraft(event.target.value)}
               onFocus={() => setFocused(true)}
               onBlur={() => setFocused(false)}
               onKeyDown={keyDown} />
        {focused ? <QuerySuggestionsListbox listRef={listRef}
                                            suggestions={suggestions}
                                            activeIdx={activeIdx}
                                            onSelect={onDraft} /> : null}
      </div>
      {!result.ok && (!focused || suggestions.length === 0) ? (
        <p className="tel-bar__error"
           role="alert">{result.error} (at char {result.offset + 1})</p>
      ) : null}
      <div className="wb-form-footer">
        <button type="submit"
                className="tel-btn tel-btn--active wb-form-footer__primary"
                disabled={!result.ok}
                data-test-id="telemetry-explorer-run">{loading ? 'Run again' : 'Run query'}</button>
      </div>
    </form>
  );
}

export function TelemetryExplorer({ endpoint, initialQuery, initialWindow, initialViz, onAlert, onDashboard }: {
  readonly endpoint: string;
  readonly initialQuery: string;
  readonly initialWindow: string | null;
  readonly initialViz: TTelemetryViz | null;
  readonly onAlert?: (query: IExplorerSavedQuery) => void;
  readonly onDashboard?: (query: IExplorerSavedQuery) => void;
}): ReactElement {
  const [q, setQ] = useState(initialQuery);
  const [draft, setDraft] = useState(q);
  const [viz, setViz] = useState(initialViz);
  const [revision, setRevision] = useState(0);
  const [forcedWindow, setForcedWindow] = useState(() => initialWindow ? windowOf(initialWindow) : null);
  const timeRange = TelemetryTimeRangeParser.extractQueryTimeRange(q);
  const window = forcedWindow ?? windowOf(timeRange);
  const bounds = useMemo(() => forcedWindow ? telemetryWindowBounds(forcedWindow, Date.now()) : {}, [forcedWindow, revision]);
  const parsed = TelemetryQueryParser.parse(q);
  const result = useMqlBatch(endpoint, parsed.ok ? [{ id: 'query', q, ...bounds }] : [], revision);
  const item = result.results[0];
  const dataset = item?.dataset;
  const reportedError = result.error ?? item?.error?.message;
  const selectedViz = viz ?? (dataset ? defaultViz(dataset) : 'table');

  const run = (query: string, override?: TWorkspaceWindow): void => {
    const suggested = TelemetryTimeRangeParser.extractQueryTimeRange(query);
    const fromPrevious = query === q ? forcedWindow : null;
    const nextWindow = override ?? fromPrevious ?? (suggested === null ? window : null);
    setDraft(query);
    setQ(query);
    setForcedWindow(nextWindow);
    setViz(null);
    setRevision((value) => value + 1);
    telemetryStateStore.writeUrlState({ q: query, window: nextWindow ?? undefined });
  };

  return (
    <section className="tel-block"
             data-test-id="telemetry-explorer"
             aria-busy={result.loading}>
      <ExplorerQueryForm endpoint={endpoint}
                         draft={draft}
                         window={window}
                         loading={result.loading}
                         onDraft={setDraft}
                         onRun={run}
                         onWindow={(next) => run(draft, next)} />
      {result.loading ? <WorkbenchSkeleton variant="telemetry"
                                           label="Running telemetry query"
                                           rows={5} /> : null}
      {reportedError ? <p className="tel-error"
                          role="alert">{reportedError}</p> : null}
      {dataset ? (
        <div className="tel-workspace__sections"
             data-test-id="telemetry-explorer-result">
          <div className="tel-workspace__toolbar">
            <Select value={selectedViz}
                    ariaLabel="Result visualization"
                    testId="telemetry-explorer-visualization"
                    options={VIZ_OPTIONS}
                    onChange={(value) => setViz(VIZ_OPTIONS.find(({ value: id }) => id === value)?.value ?? null)} />
            {onAlert ? <button type="button"
                               className="tel-btn"
                               data-test-id="telemetry-create-alert"
                               onClick={() => onAlert({ q, viz: selectedViz, window })}>Create alert from query</button> : null}
            {onDashboard ? <button type="button"
                                   className="tel-btn"
                                   data-test-id="telemetry-save-dashboard"
                                   onClick={() => onDashboard({ q, viz: selectedViz, window })}>Save to dashboard</button> : null}
          </div>
          <ExplorerDataset key={revision}
                           dataset={dataset}
                           viz={selectedViz} />
        </div>
      ) : null}
    </section>
  );
}
