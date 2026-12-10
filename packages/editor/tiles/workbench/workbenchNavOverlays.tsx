// Top progress bar, full-area opaque transition skeleton, and error banner for Workbench navigation.
import type { ReactElement } from 'react';
import { extractTraceId, TopProgressBar, TraceIdChip } from '@mosetta/ui';
import '@mosetta/ui/error-notice.css';
import '@mosetta/ui/top-progress-bar.css';
import type { IWorkbenchNavigation } from './workbenchNavigation';

export function WorkbenchNavOverlays({ nav }: { readonly nav: IWorkbenchNavigation }): ReactElement {
  return (
    <>
      <TopProgressBar active={nav.pending}
                      testId="workbench-progress-bar"
                      label="Loading workbench section" />
      {nav.slow ? (
        <div className="workbench__nav-skeleton"
             data-test-id="workbench-nav-skeleton"
             role="status"
             aria-busy="true"
             aria-label="Loading section">
          <div className="workbench__nav-skeleton-page">
            <div className="workbench__nav-skeleton-head">
              <div className="workbench__nav-skeleton-head-copy">
                <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--title" />
                <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--subtitle" />
              </div>
              <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--action" />
            </div>
            <div className="workbench__nav-skeleton-surface">
              <div className="workbench__nav-skeleton-row workbench__nav-skeleton-row--head">
                <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--col-sm" />
                <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--col-lg" />
                <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--col-xs" />
              </div>
              {[0, 1, 2, 3, 4].map((row) => (
                <div className="workbench__nav-skeleton-row"
                     key={row}>
                  <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--col-sm" />
                  <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--col-lg" />
                  <span className="workbench__nav-skeleton-line workbench__nav-skeleton-line--col-xs" />
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
      {nav.error ? (() => {
        const navTraceId = extractTraceId(nav.error) ?? (globalThis as { __mosettaTraceId__?: string }).__mosettaTraceId__;
        return (
          <div className="workbench__nav-error"
               data-test-id="workbench-nav-error"
               role="alert">
            <div className="workbench__nav-error-text">
              <strong>Could not open section</strong>
              <span>{nav.error.message}</span>
              {navTraceId ? <TraceIdChip traceId={navTraceId} /> : null}
            </div>
            <div className="workbench__nav-error-actions">
              <button type="button"
                      className="workbench__nav-error-btn workbench__nav-error-btn--primary"
                      data-test-id="workbench-nav-retry"
                      onClick={nav.retry}>
                Retry
              </button>
              <button type="button"
                      className="workbench__nav-error-btn"
                      data-test-id="workbench-nav-back"
                      onClick={nav.goBack}>
                Go back
              </button>
            </div>
          </div>
        );
      })() : null}
    </>
  );
}
