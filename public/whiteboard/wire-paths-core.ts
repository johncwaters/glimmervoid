import type { Board, Element } from '#shared/contracts/whiteboard.ts';
import type { BoardLayout, LaidOutWire } from '#shared/whiteboard-layout-core.ts';
import { WIRE_CORNER_RADIUS, pointsOfPath, roundedCornerPoints } from '#shared/whiteboard-route-core.ts';

interface Point {
  x: number;
  y: number;
}

interface HostWirePath {
  fromBoxId: string | null;
  toBoxId: string | null;
  points: readonly Point[];
}

interface WireEdge {
  toBoxId: string;
  points: readonly Point[];
  length: number;
}

interface WireGraph {
  edgesByBoxId: ReadonlyMap<string, readonly WireEdge[]>;
}

const WIRE_CORNER_STEPS = 4;
const NO_WIRE_GRAPH: WireGraph = { edgesByBoxId: new Map() };

function drawnPointsOf(wire: LaidOutWire): Point[] {
  const points = pointsOfPath(wire.path);
  if (wire.route !== 'elbow') return points;
  return roundedCornerPoints(points, WIRE_CORNER_RADIUS, WIRE_CORNER_STEPS);
}

function boxIdOfEnd(end: string | Point | undefined): string | null {
  return typeof end === 'string' ? end : null;
}

function wirePathsOf(layout: BoardLayout, recordOf: (elementId: string) => Element | undefined): HostWirePath[] {
  return layout.elements.flatMap((element) => {
    if (element.kind !== 'wire') return [];
    const record = recordOf(element.id);
    const wireRecord = record?.kind === 'wire' ? record : null;
    return [{ fromBoxId: boxIdOfEnd(wireRecord?.from), toBoxId: boxIdOfEnd(wireRecord?.to), points: drawnPointsOf(element) }];
  });
}

function pathLengthOf(points: readonly Point[]): number {
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1] as Point;
    const to = points[index] as Point;
    length += Math.hypot(to.x - from.x, to.y - from.y);
  }
  return length;
}

function collapsedFrameIdByBoxIdOf(board: Board | null): Map<string, string> {
  const frameIdByBoxId = new Map<string, string>();
  if (!board) return frameIdByBoxId;
  for (const element of board.elements.values()) {
    if (element.kind !== 'frame' || !element.collapsed) continue;
    for (const boxId of element.contains) frameIdByBoxId.set(boxId, element.id);
  }
  return frameIdByBoxId;
}

function wireGraphOf(layout: BoardLayout, board: Board): WireGraph {
  const frameIdByBoxId = collapsedFrameIdByBoxIdOf(board);
  const shownIdOf = (boxId: string) => frameIdByBoxId.get(boxId) ?? boxId;
  const edgesByBoxId = new Map<string, WireEdge[]>();
  const addEdge = (fromBoxId: string, toBoxId: string, points: readonly Point[]) => {
    const edges = edgesByBoxId.get(fromBoxId) ?? [];
    edges.push({ toBoxId, points, length: pathLengthOf(points) });
    edgesByBoxId.set(fromBoxId, edges);
  };
  for (const wirePath of wirePathsOf(layout, (elementId) => board.elements.get(elementId))) {
    if (wirePath.fromBoxId === null || wirePath.toBoxId === null || wirePath.points.length < 2) continue;
    const fromBoxId = shownIdOf(wirePath.fromBoxId);
    const toBoxId = shownIdOf(wirePath.toBoxId);
    if (fromBoxId === toBoxId) continue;
    addEdge(fromBoxId, toBoxId, wirePath.points);
    addEdge(toBoxId, fromBoxId, [...wirePath.points].reverse());
  }
  return { edgesByBoxId };
}

export { NO_WIRE_GRAPH, collapsedFrameIdByBoxIdOf, pathLengthOf, wireGraphOf };
export type { WireGraph };
