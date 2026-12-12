/**
 * @ui-surface workbench.telemetry-health — Site health, comparison metrics, and grouped errors
 * @ui-case workbench.telemetry-health.health-batch — Health batches the summary, groups and fingerprints, then opens a representative event and Canvas link on demand
 */
import { Link } from '@mosetta/react';
import {
  quoteTelemetryValue,
  telemetryHealthQueries,
  telemetryHealthSamples,
  type TTelemetryDataset,
} from '@mosetta/telemetry/query';
import { useState, type ReactElement } from 'react';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { TelemetryEventDetail } from '../telemetryEvents/eventDetail';
import type { IProjectInfo } from '../workbench/projectInfo';
import { DatasetVisualization, DatasetWarnings } from './datasetView';
import {
  canvasHref,
  datasetRows,
  explorerHref,
  printableCell,
  type ITelemetryLocation,
  type TDatasetRow,
  type TWorkspaceWindow,
} from './telemetryWorkspaceModel';
import { TelemetryWindow } from './telemetryWindow';
import { useMqlBatch } from './useMqlBatch';

interface ITelemetryHealthProps {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly pages: IProjectInfo['pages'];
}

function HealthSampleDetails({ sample, location, pages }: Omit<ITelemetryHealthProps, 'endpoint'> & {
  readonly sample: ReturnType<typeof useMqlBatch>;
}): ReactElement {
  if (sample.loading) return <WorkbenchSkeleton variant="telemetry"
                                                label="Loading stack"
                                                rows={2} />;
  const error = sample.error ?? sample.results[0]?.error?.message;
  if (error) return <p className="tel-error"
                       role="alert">{error}</p>;
  const dataset = sample.results[0]?.dataset;
  const event = dataset?.kind === 'events' ? dataset.rows[0] : undefined;
  if (!event) return <p className="tel-card__meta">No representative event in this period.</p>;
  const canvas = canvasHref(location, pages, event);
  return (
    <>
      {canvas ? (
        <Link className="tel-btn"
              data-test-id="telemetry-open-canvas"
              href={canvas}>{event.nodeId ? 'Open block in Canvas' : 'Open page in Canvas'}</Link>
      ) : null}
      <TelemetryEventDetail event={event} />
    </>
  );
}

function HealthErrorSample({ endpoint, location, pages, groupDataset, row, active, onToggle, window }: ITelemetryHealthProps & {
  readonly groupDataset: TTelemetryDataset;
  readonly row: TDatasetRow;
  readonly active: boolean;
  readonly onToggle: () => void;
  readonly window: TWorkspaceWindow;
}): ReactElement {
  const requests = telemetryHealthSamples([row], groupDataset.meta);
  const sample = useMqlBatch(endpoint, active ? requests : []);
  const fingerprint = typeof row.error === 'string' ? row.error : '';
  const query = requests[0]?.q ?? `errorFingerprint=${quoteTelemetryValue(fingerprint)}`;
  return (
    <article className="tel-workspace__fingerprint"
             data-test-id="telemetry-health-error"
             data-fingerprint={fingerprint}>
      <div className="tel-workspace__toolbar">
        <button type="button"
                className="tel-btn"
                aria-expanded={active}
                data-test-id="telemetry-health-error-expand"
                onClick={onToggle}>
          {active ? 'Hide stack' : 'Inspect stack'}
        </button>
        <code>{printableCell(row.error)}</code>
        <strong>{printableCell(row.errors)} errors</strong>
        <Link className="tel-btn"
              href={explorerHref(location, `last=${window} ${query}`)}>Open query in Explorer</Link>
      </div>
      {active ? (
        <div className="tel-workspace__stack">
          <HealthSampleDetails sample={sample}
                               location={location}
                               pages={pages} />
        </div>
      ) : null}
    </article>
  );
}

export function TelemetryHealth({ endpoint, location, pages }: ITelemetryHealthProps): ReactElement {
  const [window, setWindow] = useState<TWorkspaceWindow>('1h');
  const [group, setGroup] = useState<'route' | 'tile'>('route');
  const [opened, setOpened] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const queries = telemetryHealthQueries({ window, group });
  const result = useMqlBatch(endpoint, queries, revision);
  const sections = [
    { ...queries[0], title: 'Overview', viz: 'kpi' },
    { ...queries[1], title: group === 'route' ? 'Pages' : 'Blocks and versions', viz: 'table' },
    { ...queries[2], title: 'Error fingerprints', viz: 'table' },
  ] as const;

  return (
    <section className="tel-block"
             data-test-id="telemetry-health"
             aria-busy={result.loading}>
      <div className="tel-workspace__toolbar">
        <TelemetryWindow value={window}
                         onChange={(value) => {
                           setWindow(value);
                           setOpened(null);
                         }} />
        <div className="tel-workspace__choices"
             role="group"
             aria-label="Group site health">
          <button type="button"
                  className={`tel-btn${group === 'route' ? ' tel-btn--active' : ''}`}
                  aria-pressed={group === 'route'}
                  data-test-id="telemetry-health-group-route"
                  onClick={() => setGroup('route')}>By page</button>
          <button type="button"
                  className={`tel-btn${group === 'tile' ? ' tel-btn--active' : ''}`}
                  aria-pressed={group === 'tile'}
                  data-test-id="telemetry-health-group-tile"
                  onClick={() => setGroup('tile')}>By block and version</button>
        </div>
        <button type="button"
                className="tel-btn"
                data-test-id="telemetry-health-refresh"
                onClick={() => setRevision((value) => value + 1)}>Refresh</button>
      </div>
      {result.loading ? <WorkbenchSkeleton variant="telemetry"
                                           label="Loading site health"
                                           rows={5} /> : null}
      {result.error ? <p className="tel-error"
                         role="alert">{result.error}</p> : null}
      <div className="tel-workspace__sections">
        {sections.map(({ id, q, title, viz }) => {
          const entry = result.results.find((item) => item.id === id);
          const dataset = entry?.dataset;
          if (!entry) return null;
          return (
            <section key={id}
                     className="tel-card"
                     data-test-id="telemetry-health-section"
                     data-section={id}>
              <div className="tel-card__head">
                <h2 className="tel-card__title">{title}</h2>
                <Link className="tel-btn"
                      href={explorerHref(location, q)}>Open query in Explorer</Link>
              </div>
              {entry.error ? <p className="tel-error"
                                role="alert">{entry.error.message}</p> : null}
              {dataset ? <DatasetWarnings dataset={dataset} /> : null}
              {dataset && (id !== 'errors' || dataset.rows.length === 0)
                ? <DatasetVisualization dataset={dataset}
                                        viz={viz} /> : null}
              {dataset && id === 'errors' ? datasetRows(dataset).map((row, i) => <HealthErrorSample key={i}
                                                                                                    endpoint={endpoint}
                                                                                                    location={location}
                                                                                                    pages={pages}
                                                                                                    groupDataset={dataset}
                                                                                                    row={row}
                                                                                                    active={opened === row.error}
                                                                                                    window={window}
                                                                                                    onToggle={() => setOpened(opened === row.error ? null : printableCell(row.error))} />) : null}
            </section>
          );
        })}
      </div>
    </section>
  );
}
