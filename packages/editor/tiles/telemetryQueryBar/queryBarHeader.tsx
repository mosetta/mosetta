import { Link } from '@mosetta/react';
import type { ReactElement, RefObject } from 'react';
import type { ITelemetrySuggestion } from '../../src/telemetry/telemetryAutocomplete';
import { TelemetryStateStore, type TTelemetrySection } from '../../src/telemetry/telemetryState';

export interface IQueryBarHeaderProps {
  readonly showNav: boolean;
  readonly activeTab: TTelemetrySection;
  readonly base: string;
  readonly query: string;
  readonly scopeId: string;
  readonly onRefresh: () => void;
}

export interface IQuerySuggestionsListboxProps {
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly suggestions: readonly ITelemetrySuggestion[];
  readonly activeIdx: number;
  readonly onSelect: (insert: string) => void;
}

const NAV_TABS: ReadonlyArray<{ readonly section: TTelemetrySection; readonly label: string }> = [
  { section: 'pipeline', label: 'Pipeline' },
  { section: 'events', label: 'Events' },
  { section: 'metrics', label: 'Metrics' },
  { section: 'catalog', label: 'Catalog' },
];

export function QueryBarHeader({
  showNav,
  activeTab,
  base,
  query,
  scopeId,
  onRefresh,
}: IQueryBarHeaderProps): ReactElement {
  return (
    <div className="tel-head">
      <div>
        <h1 className="tel-title">Telemetry</h1>
        <p className="tel-subtitle">
          Filter events with one-line selectors, time ranges (last=24h, ts&gt;=-1h), and pipes (|).
        </p>
      </div>
      {showNav ? (
        <nav className="tel-nav"
             aria-label="Telemetry views">
          {NAV_TABS.map(({ section, label }) => (
            <Link key={section}
                  className={`tel-nav__link${activeTab === section ? ' tel-nav__link--active' : ''}`}
                  data-test-id={`telemetry-nav-${section}`}
                  href={TelemetryStateStore.buildPageHref({ base, section, q: query, scopeId })}>
              {label}
            </Link>
          ))}
          <button type="button"
                  className="tel-btn"
                  data-test-id="telemetry-refresh"
                  onClick={onRefresh}>
            Refresh
          </button>
        </nav>
      ) : null}
    </div>
  );
}

export function QuerySuggestionsListbox({
  listRef,
  suggestions,
  activeIdx,
  onSelect,
}: IQuerySuggestionsListboxProps): ReactElement | null {
  if (suggestions.length === 0) return null;

  return (
    <div ref={listRef}
         className="tel-suggest"
         role="listbox"
         data-test-id="telemetry-query-suggestions">
      {suggestions.map((item, idx) => (
        <button key={`${item.kind}:${item.label}`}
                type="button"
                role="option"
                aria-selected={idx === activeIdx}
                className={`tel-suggest__item${idx === activeIdx ? ' tel-suggest__item--active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(item.insert);
                }}>
          <span className="tel-mono">{item.label}</span>
          {item.hint ? <span className="tel-suggest__hint">{item.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}
