import type { ReactElement } from 'react';
import { PipelineGraphLayout, type IPipelineLayout } from './pipelineLayout';

export interface IPipelineStagesSvgProps {
  readonly layout: IPipelineLayout;
  readonly onSelectNode: (eventName: string) => void;
}

export function PipelineStagesSvg({ layout, onSelectNode }: IPipelineStagesSvgProps): ReactElement {
  const { positioned, routedEdges, width, height, cardW, gapX, padX } = layout;

  return (
    <svg className="tel-svg"
         viewBox={`0 0 ${width} ${height}`}
         data-test-id="telemetry-pipeline-svg">
      {PipelineGraphLayout.COLUMN_TITLES.map((title, idx) => (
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
              {hasErrors ? `${node.errors} errors\u00A0· p95 ${node.p95Ms}ms` : `p50 ${node.p50Ms}ms\u00A0· p95 ${node.p95Ms}ms`}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
