import { defineComponentSide, markInternalTile, useDiOptional, useRoute, useSettings } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { IPipelineResult, IPipelineStageNode } from '@mosetta/telemetry';
import { appendQueryFilter } from '@mosetta/telemetry/query';
import { useEffect, useMemo, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { basePathOf } from '../workbench/workbenchAddress';
import {
  beginTelemetryFetch,
  defaultFromForQuery,
  readTelemetryError,
  telemetryPageHref,
  TTelemetryWindow,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryPipelineSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
  readonly title?: string;
}

const COLUMN_TITLES = ['Edge', 'Gate', 'Route', 'SSR / Action', 'Edge', 'Browser'] as const;

function isEdgeExitNode(name: string): boolean {
  return name === 'request.end'
    || name === 'response.sent'
    || name.endsWith('.end')
    || name.endsWith('.finish');
}

function columnForNode(node: IPipelineStageNode): number {
  if (node.stage === 'edge') return isEdgeExitNode(node.name) ? 4 : 0;
  if (node.stage === 'gate') return 1;
  if (node.stage === 'route') return 2;
  if (node.stage === 'client') return 5;
  return 3;
}

function nodeRowPriority(name: string): number {
  if (name === 'request.start' || name === 'request.end') return 0;
  return 1;
}

interface IPositionedNode {
  readonly node: IPipelineStageNode;
  readonly col: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface IRoutedEdge {
  readonly key: string;
  readonly d: string;
  readonly strokeWidth: number;
  readonly stroke: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly labelAnchor: 'middle' | 'start';
  readonly traces: number;
  readonly hasErrors: boolean;
}

const EMPTY_PIPELINE: IPipelineResult = {
  rootTraces: 0,
  rootVisitors: 0,
  totalEvents: 0,
  totalErrors: 0,
  routes: [],
  nodes: [],
  edges: [],
};

function TelemetryPipeline() {
  const settings = useSettings<ITelemetryPipelineSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q, rev } = useTelemetryQueryState({ query: settings.query, window: settings.window });

  const [pipeline, setPipeline] = useState<IPipelineResult>(EMPTY_PIPELINE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!endpoint) return undefined;
    const ctrl = new AbortController();
    const done = beginTelemetryFetch();
    const params = new URLSearchParams();
    const from = defaultFromForQuery(q);
    if (from) params.set('from', from);
    if (q.trim()) params.set('q', q.trim());

    setLoading(true);
    setError(null);
    fetch(`${endpoint}/pipeline?${params.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(await readTelemetryError(res, 'Pipeline load failed'));
        setPipeline(await res.json() as IPipelineResult);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load pipeline');
      })
      .finally(() => {
        done();
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [endpoint, q, rev]);

  const { positioned, routedEdges, width, height, cardW, gapX, padX } = useMemo(() => {
    const colCount = COLUMN_TITLES.length;
    const columns: IPipelineStageNode[][] = Array.from({ length: colCount }, () => []);
    for (const node of pipeline.nodes) {
      columns[columnForNode(node)].push(node);
    }
    for (const colNodes of columns) {
      colNodes.sort((a, b) => (nodeRowPriority(a.name) - nodeRowPriority(b.name))
        || (b.traces - a.traces)
        || a.name.localeCompare(b.name));
    }

    const cardW = 152;
    const cardH = 74;
    const gapX = 40;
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
          col: colIdx,
          x: padX + colIdx * (cardW + gapX),
          y: padY + rowIdx * (cardH + gapY),
          w: cardW,
          h: cardH,
        };
        list.push(entry);
        map.set(node.name, entry);
      });
    });

    const nodesBottomY = padY + maxRows * cardH + Math.max(0, maxRows - 1) * gapY;
    const maxEdge = Math.max(1, ...pipeline.edges.map((e) => e.traces));
    const routed: IRoutedEdge[] = [];
    let bypassIdx = 0;
    let maxLaneY = nodesBottomY;

    for (const edge of pipeline.edges) {
      const from = map.get(edge.from);
      const to = map.get(edge.to);
      if (!from || !to) continue;

      const strokeWidth = 1.5 + (edge.traces / maxEdge) * 4.5;
      const hasErrors = edge.errors > 0;
      const stroke = hasErrors ? '#dc2626' : '#94a3b8';
      const hasIntermediateNodes = to.col > from.col + 1
        && columns.slice(from.col + 1, to.col).some((c) => c.length > 0);

      if (to.col === from.col && to.y > from.y && (to.y - (from.y + from.h)) <= gapY + 2) {
        const x = from.x + from.w / 2;
        const y1 = from.y + from.h;
        const y2 = to.y;
        routed.push({
          key: `${edge.from}->${edge.to}`,
          d: `M ${x} ${y1} L ${x} ${y2}`,
          strokeWidth,
          stroke,
          labelX: x + 8,
          labelY: (y1 + y2) / 2 + 3,
          labelAnchor: 'start',
          traces: edge.traces,
          hasErrors,
        });
      } else if (to.col > from.col && !hasIntermediateNodes) {
        const x1 = from.x + from.w;
        const y1 = from.y + from.h / 2;
        const x2 = to.x;
        const y2 = to.y + to.h / 2;
        const dx = Math.max(20, Math.abs(x2 - x1) * 0.45);
        routed.push({
          key: `${edge.from}->${edge.to}`,
          d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
          strokeWidth,
          stroke,
          labelX: (x1 + x2) / 2,
          labelY: (y1 + y2) / 2 - 5,
          labelAnchor: 'middle',
          traces: edge.traces,
          hasErrors,
        });
      } else {
        const laneY = nodesBottomY + 22 + bypassIdx * 20;
        bypassIdx++;
        if (laneY > maxLaneY) maxLaneY = laneY;
        const x1 = from.x + from.w * (to.col >= from.col ? 0.5 : 0.6);
        const y1 = from.y + from.h;
        const x2 = to.x + to.w * (to.col >= from.col ? 0.5 : 0.4);
        const y2 = to.y + to.h;
        const dir = x2 >= x1 ? 1 : -1;
        const r = Math.min(14, Math.abs(x2 - x1) / 4, Math.max(4, laneY - Math.max(y1, y2)));
        const d = `M ${x1} ${y1} L ${x1} ${laneY - r} Q ${x1} ${laneY}, ${x1 + dir * r} ${laneY} L ${x2 - dir * r} ${laneY} Q ${x2} ${laneY}, ${x2} ${laneY - r} L ${x2} ${y2}`;
        routed.push({
          key: `${edge.from}->${edge.to}`,
          d,
          strokeWidth,
          stroke,
          labelX: (x1 + x2) / 2,
          labelY: laneY - 5,
          labelAnchor: 'middle',
          traces: edge.traces,
          hasErrors,
        });
      }
    }

    return {
      positioned: list,
      routedEdges: routed,
      width: padX * 2 + colCount * cardW + (colCount - 1) * gapX,
      height: Math.max(nodesBottomY + 20, maxLaneY + 20),
      cardW,
      gapX,
      padX,
    };
  }, [pipeline]);

  if (!endpoint) return null;

  const openEventsForNode = (eventName: string): void => {
    const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry');
    const base = basePathOf(route?.pattern ?? null, pathname);
    const nextQ = appendQueryFilter(q, 'event', eventName);
    const href = telemetryPageHref(base, 'events', { q: nextQ }, scopeId);
    if (router?.active) void router.navigate(href);
    else if (typeof window !== 'undefined') window.location.assign(href);
  };

  return (
    <div className="tel-block"
         data-test-id="telemetry-pipeline">
      {error ? <div className="tel-error">{error}</div> : null}
      <div className="tel-card">
        {settings.title ? (
          <div className="tel-card__head">
            <h2 className="tel-card__title">{settings.title}</h2>
            <span className="tel-card__meta">{loading ? 'Loading…' : `${pipeline.rootTraces} traces`}</span>
          </div>
        ) : null}
        {pipeline.nodes.length === 0 ? (
          <div className="tel-empty">
            {loading ? 'Loading pipeline…' : 'No traced events yet for the current query. Visit a page of your site to populate the route pipeline.'}
          </div>
        ) : (
          <svg className="tel-svg"
               viewBox={`0 0 ${width} ${height}`}
               data-test-id="telemetry-pipeline-svg">
            {COLUMN_TITLES.map((title, idx) => (
              <text key={`${title}-${idx}`}
                    x={padX + idx * (cardW + gapX) + cardW / 2}
                    y={18}
                    textAnchor="middle"
                    fontSize="11"
                    fontWeight="600"
                    fill="#64748b">
                {title}
              </text>
            ))}
            {routedEdges.map((edge) => (
              <g key={edge.key}>
                <path d={edge.d}
                      fill="none"
                      stroke={edge.stroke}
                      strokeOpacity="0.65"
                      strokeWidth={edge.strokeWidth} />
                <text x={edge.labelX}
                      y={edge.labelY}
                      textAnchor={edge.labelAnchor}
                      fontSize="10"
                      fill={edge.hasErrors ? '#b91c1c' : '#475569'}>
                  {edge.traces}
                </text>
              </g>
            ))}
            {positioned.map(({ node, x, y, w, h }) => {
              const hasErrors = node.errors > 0;
              return (
                <g key={node.name}
                   className="tel-node"
                   data-test-id={`telemetry-node-${node.name}`}
                   onClick={() => openEventsForNode(node.name)}>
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
                    {node.name.length > 18 ? `${node.name.slice(0, 17)}…` : node.name}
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
        )}
      </div>
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryPipelineSettings>({
  Component: TelemetryPipeline,
  defaultSettings() {
    return { query: '' };
  },
}));
