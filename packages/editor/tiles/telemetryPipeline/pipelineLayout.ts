import type { IPipelineEdge, IPipelineResult, IPipelineStageNode } from '@mosetta/telemetry';

export interface IPositionedPipelineNode {
  readonly node: IPipelineStageNode;
  readonly col: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface IRoutedPipelineEdge {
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

export interface IPipelineLayout {
  readonly positioned: readonly IPositionedPipelineNode[];
  readonly routedEdges: readonly IRoutedPipelineEdge[];
  readonly width: number;
  readonly height: number;
  readonly cardW: number;
  readonly gapX: number;
  readonly padX: number;
}

interface IEdgeStyle {
  readonly key: string;
  readonly strokeWidth: number;
  readonly stroke: string;
  readonly traces: number;
  readonly hasErrors: boolean;
}

const CARD_W = 152;
const CARD_H = 74;
const GAP_X = 40;
const GAP_Y = 18;
const PAD_X = 16;
const PAD_Y = 34;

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
  return name === 'request.start' || name === 'request.end' ? 0 : 1;
}

/**
 * Pure DAG layout and SVG edge router for the telemetry request pipeline visualization.
 */
export class PipelineGraphLayout {
  static readonly COLUMN_TITLES = ['Edge', 'Gate', 'Route', 'SSR / Action', 'Edge', 'Browser'] as const;

  static compute(pipeline: IPipelineResult): IPipelineLayout {
    const colCount = PipelineGraphLayout.COLUMN_TITLES.length;
    const columns = PipelineGraphLayout.groupIntoColumns(pipeline.nodes, colCount);
    const { positioned, nodeMap, maxRows } = PipelineGraphLayout.positionNodes(columns);
    const nodesBottomY = PAD_Y + maxRows * CARD_H + Math.max(0, maxRows - 1) * GAP_Y;
    const { routedEdges, maxLaneY } = PipelineGraphLayout.routeEdges({
      edges: pipeline.edges,
      columns,
      nodeMap,
      nodesBottomY,
    });

    return {
      positioned,
      routedEdges,
      width: PAD_X * 2 + colCount * CARD_W + (colCount - 1) * GAP_X,
      height: Math.max(nodesBottomY + 20, maxLaneY + 20),
      cardW: CARD_W,
      gapX: GAP_X,
      padX: PAD_X,
    };
  }

  private static groupIntoColumns(
    nodes: readonly IPipelineStageNode[],
    colCount: number,
  ): IPipelineStageNode[][] {
    const columns: IPipelineStageNode[][] = Array.from({ length: colCount }, () => []);
    for (const node of nodes) {
      columns[columnForNode(node)].push(node);
    }
    for (const colNodes of columns) {
      colNodes.sort((a, b) => (nodeRowPriority(a.name) - nodeRowPriority(b.name))
        || (b.traces - a.traces)
        || a.name.localeCompare(b.name));
    }
    return columns;
  }

  private static positionNodes(columns: readonly (readonly IPipelineStageNode[])[]): {
    readonly positioned: IPositionedPipelineNode[];
    readonly nodeMap: Map<string, IPositionedPipelineNode>;
    readonly maxRows: number;
  } {
    const positioned: IPositionedPipelineNode[] = [];
    const nodeMap = new Map<string, IPositionedPipelineNode>();
    let maxRows = 1;

    columns.forEach((colNodes, colIdx) => {
      if (colNodes.length > maxRows) maxRows = colNodes.length;
      colNodes.forEach((node, rowIdx) => {
        const entry: IPositionedPipelineNode = {
          node,
          col: colIdx,
          x: PAD_X + colIdx * (CARD_W + GAP_X),
          y: PAD_Y + rowIdx * (CARD_H + GAP_Y),
          w: CARD_W,
          h: CARD_H,
        };
        positioned.push(entry);
        nodeMap.set(node.name, entry);
      });
    });

    return { positioned, nodeMap, maxRows };
  }

  private static routeEdges(options: {
    readonly edges: readonly IPipelineEdge[];
    readonly columns: readonly (readonly IPipelineStageNode[])[];
    readonly nodeMap: Map<string, IPositionedPipelineNode>;
    readonly nodesBottomY: number;
  }): { readonly routedEdges: IRoutedPipelineEdge[]; readonly maxLaneY: number } {
    const { edges, columns, nodeMap, nodesBottomY } = options;
    const maxEdge = Math.max(1, ...edges.map((e) => e.traces));
    const routedEdges: IRoutedPipelineEdge[] = [];
    let bypassIdx = 0;
    let maxLaneY = nodesBottomY;

    for (const edge of edges) {
      const from = nodeMap.get(edge.from);
      const to = nodeMap.get(edge.to);
      if (!from || !to) continue;

      const style = PipelineGraphLayout.edgeStyle(edge, maxEdge);
      const hasIntermediate = to.col > from.col + 1
        && columns.slice(from.col + 1, to.col).some((c) => c.length > 0);

      if (to.col === from.col && to.y > from.y && (to.y - (from.y + from.h)) <= GAP_Y + 2) {
        routedEdges.push(PipelineGraphLayout.routeVerticalEdge(from, to, style));
      } else if (to.col > from.col && !hasIntermediate) {
        routedEdges.push(PipelineGraphLayout.routeForwardEdge(from, to, style));
      } else {
        const laneY = nodesBottomY + 22 + bypassIdx * 20;
        bypassIdx += 1;
        if (laneY > maxLaneY) maxLaneY = laneY;
        routedEdges.push(PipelineGraphLayout.routeBypassEdge({ from, to, laneY, style }));
      }
    }

    return { routedEdges, maxLaneY };
  }

  private static edgeStyle(edge: IPipelineEdge, maxEdge: number): IEdgeStyle {
    const hasErrors = edge.errors > 0;
    return {
      key: `${edge.from}->${edge.to}`,
      strokeWidth: 1.5 + (edge.traces / maxEdge) * 4.5,
      stroke: hasErrors ? '#dc2626' : '#94a3b8',
      traces: edge.traces,
      hasErrors,
    };
  }

  private static routeVerticalEdge(
    from: IPositionedPipelineNode,
    to: IPositionedPipelineNode,
    style: IEdgeStyle,
  ): IRoutedPipelineEdge {
    const x = from.x + from.w / 2;
    const y1 = from.y + from.h;
    const y2 = to.y;
    return {
      ...style,
      d: `M ${x} ${y1} L ${x} ${y2}`,
      labelX: x + 8,
      labelY: (y1 + y2) / 2 + 3,
      labelAnchor: 'start',
    };
  }

  private static routeForwardEdge(
    from: IPositionedPipelineNode,
    to: IPositionedPipelineNode,
    style: IEdgeStyle,
  ): IRoutedPipelineEdge {
    const x1 = from.x + from.w;
    const y1 = from.y + from.h / 2;
    const x2 = to.x;
    const y2 = to.y + to.h / 2;
    const dx = Math.max(20, Math.abs(x2 - x1) * 0.45);
    return {
      ...style,
      d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2 - 5,
      labelAnchor: 'middle',
    };
  }

  private static routeBypassEdge(options: {
    readonly from: IPositionedPipelineNode;
    readonly to: IPositionedPipelineNode;
    readonly laneY: number;
    readonly style: IEdgeStyle;
  }): IRoutedPipelineEdge {
    const { from, to, laneY, style } = options;
    const x1 = from.x + from.w * (to.col >= from.col ? 0.5 : 0.6);
    const y1 = from.y + from.h;
    const x2 = to.x + to.w * (to.col >= from.col ? 0.5 : 0.4);
    const y2 = to.y + to.h;
    const dir = x2 >= x1 ? 1 : -1;
    const r = Math.min(14, Math.abs(x2 - x1) / 4, Math.max(4, laneY - Math.max(y1, y2)));
    const d = `M ${x1} ${y1} L ${x1} ${laneY - r} Q ${x1} ${laneY}, ${x1 + dir * r} ${laneY} L ${x2 - dir * r} ${laneY} Q ${x2} ${laneY}, ${x2} ${laneY - r} L ${x2} ${y2}`;
    return {
      ...style,
      d,
      labelX: (x1 + x2) / 2,
      labelY: laneY - 5,
      labelAnchor: 'middle',
    };
  }
}
