import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IPipelineResult, IPipelineStageNode, ITelemetryEvent, ITelemetryQueryResult, TTelemetryStage } from '@mosetta/telemetry';
import { useHostCapability } from '../workbench/projectInfo';
import '../content/workbenchScale.css';
import './telemetryView.css';

type TTab = 'pipeline' | 'table';
type TWindowKey = '15m' | '1h' | '24h' | '7d' | 'all';

const STAGE_COLUMN: Record<TTelemetryStage, number> = {
  edge: 0,
  gate: 1,
  route: 2,
  ssr: 3,
  action: 3,
  worker: 3,
  client: 4,
};

const COLUMN_TITLES = ['Edge', 'Gate', 'Route', 'SSR / Action', 'Browser'] as const;

function windowFromIso(key: TWindowKey): string | undefined {
  const now = Date.now();
  if (key === '15m') return new Date(now - 15 * 60_000).toISOString();
  if (key === '1h') return new Date(now - 60 * 60_000).toISOString();
  if (key === '24h') return new Date(now - 24 * 60 * 60_000).toISOString();
  if (key === '7d') return new Date(now - 7 * 24 * 60 * 60_000).toISOString();
  return undefined;
}

function shortTime(iso: string): string {
  const t = iso.indexOf('T');
  if (t < 0) return iso;
  return iso.slice(t + 1, t + 13);
}

interface IPositionedNode {
  readonly node: IPipelineStageNode;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function PipelineGraph({ pipeline, onSelectNode }: { readonly pipeline: IPipelineResult; readonly onSelectNode: (name: string) => void }) {
  const { positioned, byName, width, height } = useMemo(() => {
    const columns: IPipelineStageNode[][] = [[], [], [], [], []];
    for (const node of pipeline.nodes) {
      const col = STAGE_COLUMN[node.stage] ?? 3;
      columns[col].push(node);
    }
    const cardW = 166;
    const cardH = 74;
    const gapX = 48;
    const gapY = 18;
    const padX = 16;
    const padY = 34;

    const list: IPositionedNode[] = [];
    const map = new Map<string, IPositionedNode>();
    let maxRows = 1;

    columns.forEach((colNodes, colIdx) => {
      if (colNodes.length > maxRows) maxRows = colNodes.length;
      colNodes.forEach((node, rowIdx) => {
        const entry: IPositionedNode = {
          node,
          x: padX + colIdx * (cardW + gapX),
          y: padY + rowIdx * (cardH + gapY),
          w: cardW,
          h: cardH,
        };
        list.push(entry);
        map.set(node.name, entry);
      });
    });

    return {
      positioned: list,
      byName: map,
      width: padX * 2 + 5 * cardW + 4 * gapX,
      height: padY + maxRows * (cardH + gapY) + 16,
    };
  }, [pipeline]);

  if (pipeline.nodes.length === 0) {
    return <div className="tel-view__empty">No traced events yet for the selected filters. Visit a page of your site to populate the route pipeline.</div>;
  }

  const maxEdge = Math.max(1, ...pipeline.edges.map((e) => e.traces));

  return (
    <div className="tel-view__pipeline-box">
      <svg className="tel-view__svg"
           viewBox={`0 0 ${width} ${height}`}
           data-test-id="telemetry-pipeline-svg">
        {COLUMN_TITLES.map((title, idx) => (
          <text key={title}
                x={16 + idx * (166 + 48) + 83}
                y={18}
                textAnchor="middle"
                fontSize="11"
                fontWeight="600"
                fill="#64748b">
            {title}
          </text>
        ))}
        {pipeline.edges.map((edge) => {
          const from = byName.get(edge.from);
          const to = byName.get(edge.to);
          if (!from || !to) return null;
          const x1 = from.x + from.w;
          const y1 = from.y + from.h / 2;
          const x2 = to.x;
          const y2 = to.y + to.h / 2;
          const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
          const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
          const strokeWidth = 1.5 + (edge.traces / maxEdge) * 4.5;
          const stroke = edge.errors > 0 ? '#dc2626' : '#94a3b8';
          const midX = (x1 + x2) / 2;
          const midY = (y1 + y2) / 2 - 4;
          return (
            <g key={`${edge.from}->${edge.to}`}>
              <path d={d}
                    fill="none"
                    stroke={stroke}
                    strokeOpacity="0.65"
                    strokeWidth={strokeWidth} />
              <text x={midX}
                    y={midY}
                    textAnchor="middle"
                    fontSize="10"
                    fill={edge.errors > 0 ? '#b91c1c' : '#475569'}>
                {edge.traces}
              </text>
            </g>
          );
        })}
        {positioned.map(({ node, x, y, w, h }) => {
          const hasErrors = node.errors > 0;
          return (
            <g key={node.name}
               className="tel-view__node"
               data-test-id={`telemetry-node-${node.name}`}
               onClick={() => onSelectNode(node.name)}>
              <rect x={x}
                    y={y}
                    width={w}
                    height={h}
                    rx={8}
                    fill={hasErrors ? '#fef2f2' : '#ffffff'}
                    stroke={hasErrors ? '#ef4444' : '#cbd5e1'}
                    strokeWidth={1.5} />
              <text x={x + 10}
                    y={y + 20}
                    fontSize="12"
                    fontWeight="600"
                    fill={hasErrors ? '#991b1b' : '#0f172a'}>
                {node.name.length > 20 ? `${node.name.slice(0, 19)}…` : node.name}
              </text>
              <text x={x + 10}
                    y={y + 39}
                    fontSize="11"
                    fill="#334155">
                {`${node.traces} traces (${node.shareOfRoot}%)`}
              </text>
              <text x={x + 10}
                    y={y + 56}
                    fontSize="10"
                    fill={hasErrors ? '#b91c1c' : '#64748b'}>
                {hasErrors ? `${node.errors} errors · p95 ${node.p95Ms}ms` : `p50 ${node.p50Ms}ms · p95 ${node.p95Ms}ms`}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Workbench section for inspecting distributed route traces, event tables, custom attrs, and the visual pipeline. */
export function TelemetryView() {
  const endpoint = useHostCapability('telemetry');
  const [tab, setTab] = useState<TTab>('pipeline');
  const [windowKey, setWindowKey] = useState<TWindowKey>('1h');
  const [routeFilter, setRouteFilter] = useState('');
  const [traceFilter, setTraceFilter] = useState('');
  const [nameFilter, setNameFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState('');
  const [searchFilter, setSearchFilter] = useState('');
  const [attrKey, setAttrKey] = useState('');
  const [attrValue, setAttrValue] = useState('');
  const [live, setLive] = useState(false);

  const [queryResult, setQueryResult] = useState<ITelemetryQueryResult>({ events: [], total: 0, hasMore: false });
  const [pipeline, setPipeline] = useState<IPipelineResult>({
    rootTraces: 0,
    rootVisitors: 0,
    totalEvents: 0,
    totalErrors: 0,
    routes: [],
    nodes: [],
    edges: [],
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  const load = useCallback(async () => {
    if (!endpoint) return;
    setLoading(true);
    setError(null);
    try {
      const from = windowFromIso(windowKey);
      const qParams = new URLSearchParams();
      const pParams = new URLSearchParams();
      if (from) {
        qParams.set('from', from);
        pParams.set('from', from);
      }
      if (routeFilter) {
        qParams.set('route', routeFilter);
        pParams.set('route', routeFilter);
      }
      if (traceFilter.trim()) qParams.set('traceId', traceFilter.trim());
      if (nameFilter.trim()) qParams.set('name', nameFilter.trim());
      if (levelFilter) qParams.set('level', levelFilter);
      if (searchFilter.trim()) qParams.set('search', searchFilter.trim());
      if (attrKey.trim() && attrValue.trim()) {
        qParams.set(`attr.${attrKey.trim()}`, attrValue.trim());
        pParams.set(`attr.${attrKey.trim()}`, attrValue.trim());
      }
      qParams.set('limit', '150');

      const [qRes, pRes] = await Promise.all([
        fetch(`${endpoint}/query?${qParams.toString()}`),
        fetch(`${endpoint}/pipeline?${pParams.toString()}`),
      ]);
      if (!qRes.ok) throw new Error(`Query failed (${qRes.status})`);
      if (!pRes.ok) throw new Error(`Pipeline failed (${pRes.status})`);
      setQueryResult(await qRes.json() as ITelemetryQueryResult);
      setPipeline(await pRes.json() as IPipelineResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load telemetry');
    } finally {
      setLoading(false);
    }
  }, [endpoint, windowKey, routeFilter, traceFilter, nameFilter, levelFilter, searchFilter, attrKey, attrValue]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!live || !endpoint || typeof EventSource === 'undefined') {
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      return;
    }
    const es = new EventSource(`${endpoint}/tail`);
    eventSourceRef.current = es;
    es.onmessage = (msg) => {
      try {
        const incoming = JSON.parse(msg.data) as ITelemetryEvent[];
        if (!Array.isArray(incoming) || incoming.length === 0) return;
        setQueryResult((prev) => ({
          events: [...incoming.reverse(), ...prev.events].slice(0, 200),
          total: prev.total + incoming.length,
          hasMore: prev.hasMore,
        }));
      } catch {
        // ignore malformed SSE chunk
      }
    };
    return () => {
      es.close();
      eventSourceRef.current = null;
    };
  }, [live, endpoint]);

  if (!endpoint) {
    return (
      <div className="tel-view"
           data-test-id="telemetry-unavailable">
        <h1 className="tel-view__title">Telemetry</h1>
        <p className="tel-view__subtitle">
          Telemetry is not enabled on this host. Configure TELEMETRY_INGEST_URL and TELEMETRY_INGEST_SECRET (or run mosetta dev) to inspect route traces and errors.
        </p>
      </div>
    );
  }

  return (
    <div className="tel-view"
         data-test-id="telemetry-view">
      <div className="tel-view__head">
        <div>
          <h1 className="tel-view__title">Telemetry &amp; Route Pipeline</h1>
          <p className="tel-view__subtitle">
            Unified server-to-browser route traces, errors, and custom tile events.
          </p>
        </div>
        <div className="tel-view__tabs">
          <button type="button"
                  className={`tel-view__btn${tab === 'pipeline' ? ' tel-view__btn--active' : ''}`}
                  data-test-id="telemetry-tab-pipeline"
                  onClick={() => setTab('pipeline')}>
            Pipeline Graph
          </button>
          <button type="button"
                  className={`tel-view__btn${tab === 'table' ? ' tel-view__btn--active' : ''}`}
                  data-test-id="telemetry-tab-table"
                  onClick={() => setTab('table')}>
            {`Events (${queryResult.total})`}
          </button>
          <button type="button"
                  className={`tel-view__btn${live ? ' tel-view__btn--live' : ''}`}
                  data-test-id="telemetry-live-toggle"
                  onClick={() => setLive((prev) => !prev)}>
            {live ? 'Live Tail: ON' : 'Live Tail'}
          </button>
          <button type="button"
                  className="tel-view__btn"
                  data-test-id="telemetry-refresh"
                  onClick={() => void load()}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="tel-view__filters">
        <select className="tel-view__select"
                aria-label="Time range"
                value={windowKey}
                onChange={(e) => setWindowKey(e.target.value as TWindowKey)}>
          <option value="15m">Last 15m</option>
          <option value="1h">Last 1h</option>
          <option value="24h">Last 24h</option>
          <option value="7d">Last 7d</option>
          <option value="all">All</option>
        </select>
        <select className="tel-view__select"
                aria-label="Route filter"
                value={routeFilter}
                onChange={(e) => setRouteFilter(e.target.value)}>
          <option value="">All routes</option>
          {pipeline.routes.map((r) => <option key={r}
                                              value={r}>{r}</option>)}
        </select>
        <select className="tel-view__select"
                aria-label="Level filter"
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value)}>
          <option value="">All levels</option>
          <option value="error">Errors</option>
          <option value="warn">Warnings</option>
          <option value="info">Info</option>
          <option value="debug">Debug</option>
        </select>
        <input className="tel-view__input tel-view__input--wide"
               placeholder="traceId"
               value={traceFilter}
               onChange={(e) => setTraceFilter(e.target.value)} />
        <input className="tel-view__input"
               placeholder="event name"
               value={nameFilter}
               onChange={(e) => setNameFilter(e.target.value)} />
        <input className="tel-view__input"
               placeholder="attr key (e.g. productId)"
               value={attrKey}
               onChange={(e) => setAttrKey(e.target.value)} />
        <input className="tel-view__input"
               placeholder="attr value"
               value={attrValue}
               onChange={(e) => setAttrValue(e.target.value)} />
        <input className="tel-view__input"
               placeholder="search text"
               value={searchFilter}
               onChange={(e) => setSearchFilter(e.target.value)} />
        {(traceFilter || nameFilter || routeFilter || levelFilter || attrKey || attrValue || searchFilter) ? (
          <button type="button"
                  className="tel-view__btn"
                  onClick={() => {
                    setRouteFilter('');
                    setTraceFilter('');
                    setNameFilter('');
                    setLevelFilter('');
                    setAttrKey('');
                    setAttrValue('');
                    setSearchFilter('');
                  }}>
            Clear
          </button>
        ) : null}
      </div>

      {error ? <div className="tel-view__empty">{error}</div> : null}

      <div className="tel-view__kpis">
        <div className="tel-view__kpi">
          <div className="tel-view__kpi-label">Traces</div>
          <div className="tel-view__kpi-value">{pipeline.rootTraces}</div>
        </div>
        <div className="tel-view__kpi">
          <div className="tel-view__kpi-label">Visitors</div>
          <div className="tel-view__kpi-value">{pipeline.rootVisitors}</div>
        </div>
        <div className="tel-view__kpi">
          <div className="tel-view__kpi-label">Events</div>
          <div className="tel-view__kpi-value">{pipeline.totalEvents}</div>
        </div>
        <div className="tel-view__kpi">
          <div className="tel-view__kpi-label">Errors</div>
          <div className={`tel-view__kpi-value${pipeline.totalErrors > 0 ? ' tel-view__kpi-value--error' : ''}`}>
            {pipeline.totalErrors}
          </div>
        </div>
      </div>

      {tab === 'pipeline' ? (
        <PipelineGraph pipeline={pipeline}
                       onSelectNode={(name) => {
                         setNameFilter(name);
                         setTab('table');
                       }} />
      ) : (
        <div className="tel-view__table-wrap">
          {queryResult.events.length === 0 ? (
            <div className="tel-view__empty">No events match the current filters.</div>
          ) : (
            <table className="tel-view__table"
                   data-test-id="telemetry-events-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Stage</th>
                  <th>Event</th>
                  <th>Route / Path</th>
                  <th>Tile</th>
                  <th>Dur / Status</th>
                  <th>Trace</th>
                  <th>Details &amp; Attrs</th>
                </tr>
              </thead>
              <tbody>
                {queryResult.events.map((ev, idx) => {
                  const isErr = ev.kind === 'error' || ev.level === 'error' || ev.statusCode >= 500;
                  const isExpanded = expandedIndex === idx;
                  return [
                    <tr key={`row-${idx}-${ev.ts}`}
                        className={`tel-view__row${isErr ? ' tel-view__row--error' : ''}`}
                        onClick={() => setExpandedIndex(isExpanded ? null : idx)}>
                      <td className="tel-view__mono">{shortTime(ev.ts)}</td>
                      <td>
                        <span className={`tel-view__badge${isErr ? ' tel-view__badge--error' : ev.level === 'warn' ? ' tel-view__badge--warn' : ev.stage === 'client' ? ' tel-view__badge--client' : ''}`}>
                          {ev.stage}
                        </span>
                      </td>
                      <td className="tel-view__mono">{ev.name}</td>
                      <td className="tel-view__mono">{ev.route || ev.path || '—'}</td>
                      <td className="tel-view__mono">{ev.tileName ? `${ev.tileName}${ev.tileSide ? `:${ev.tileSide}` : ''}` : '—'}</td>
                      <td className="tel-view__mono">
                        {`${ev.durationMs ? `${ev.durationMs}ms` : '—'}${ev.statusCode ? ` · ${ev.statusCode}` : ''}`}
                      </td>
                      <td>
                        {ev.traceId ? (
                          <button type="button"
                                  className="tel-view__chip"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setTraceFilter(ev.traceId);
                                  }}>
                            {ev.traceId.slice(0, 13)}
                          </button>
                        ) : '—'}
                      </td>
                      <td>
                        {ev.message ? <div>{ev.message}</div> : null}
                        <div>
                          {Object.entries(ev.attrs).slice(0, 6).map(([k, v]) => (
                            <button key={k}
                                    type="button"
                                    className="tel-view__chip"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setAttrKey(k);
                                      setAttrValue(String(v ?? ''));
                                    }}>
                              {`${k}=${String(v ?? '')}`}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>,
                    isExpanded ? (
                      <tr key={`detail-${idx}-${ev.ts}`}>
                        <td colSpan={8}
                            className="tel-view__detail">
                          {JSON.stringify(ev, null, 2)}
                        </td>
                      </tr>
                    ) : null,
                  ];
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
