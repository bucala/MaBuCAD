import type { PlacedPart } from "@/assembly/parts";
import { transformToMatrix } from "@/assembly/transforms";
import type { DrawingItemMap, DrawingViewData } from "@/types/document";

import { isViewPointVisible, sheetPointToView, viewPointToSheet, type Point } from "./drawingGeometry";

/**
 * Which component is seen where in a projected view of an assembly.
 *
 * A view caches only lines, and a line doesn't say whose it is. The map is a coarse picture
 * of the same view with component numbers for colours, drawn from the parts' meshes with
 * the nearest surface winning, so a covered part never claims the spot of the one before it.
 */

type Vector = [number, number, number];

/** The view's own axes in world space; `direction` points from the model to the viewer. */
export interface ViewAxes {
  xAxis: Vector;
  yAxis: Vector;
  direction: Vector;
}

/** The half of the model a section has cut away. */
export interface SectionCut {
  axis: "x" | "y" | "z";
  offset: number;
  keepPositiveSide: boolean;
}

/** Cells along the longer side of a view. */
const RESOLUTION = 320;

const dot = (a: Vector, x: number, y: number, z: number) => a[0] * x + a[1] * y + a[2] * z;

export function buildItemMap(
  parts: readonly PlacedPart[],
  axes: ViewAxes,
  frame: { originX: number; originY: number; width: number; height: number },
  cut?: SectionCut,
): DrawingItemMap {
  const cell = Math.max(frame.width, frame.height) / RESOLUTION;
  const columns = Math.max(1, Math.ceil(frame.width / cell));
  const rows = Math.max(1, Math.ceil(frame.height / cell));
  const owner = new Uint32Array(columns * rows);
  const nearest = new Float64Array(columns * rows).fill(-Infinity);
  const facesAway = new Uint8Array(columns * rows);
  // Two parts in contact share a depth, give or take their tessellation.
  const same = cell / 10;
  const cutIndex = cut ? { x: 0, y: 1, z: 2 }[cut.axis] : 0;

  parts.forEach(({ mesh, transform }, index) => {
    const m = transformToMatrix(transform).elements;
    const count = mesh.positions.length / 3;
    const u = new Float64Array(count);
    const v = new Float64Array(count);
    const depth = new Float64Array(count);
    const along = new Float64Array(count);
    for (let i = 0; i < count; i += 1) {
      const [px, py, pz] = [mesh.positions[i * 3]!, mesh.positions[i * 3 + 1]!, mesh.positions[i * 3 + 2]!];
      const x = m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!;
      const y = m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!;
      const z = m[2]! * px + m[6]! * py + m[10]! * pz + m[14]!;
      u[i] = (dot(axes.xAxis, x, y, z) - frame.originX) / cell;
      v[i] = (dot(axes.yAxis, x, y, z) - frame.originY) / cell;
      depth[i] = dot(axes.direction, x, y, z);
      along[i] = [x, y, z][cutIndex]!;
    }

    for (let i = 0; i < mesh.indices.length; i += 3) {
      const [a, b, c] = [mesh.indices[i]!, mesh.indices[i + 1]!, mesh.indices[i + 2]!];
      const area = (u[b]! - u[a]!) * (v[c]! - v[a]!) - (u[c]! - u[a]!) * (v[b]! - v[a]!);
      if (Math.abs(area) < 1e-12) continue;
      const away = area < 0 ? 1 : 0;
      const fromColumn = Math.max(0, Math.ceil(Math.min(u[a]!, u[b]!, u[c]!) - 0.5));
      const toColumn = Math.min(columns - 1, Math.floor(Math.max(u[a]!, u[b]!, u[c]!) - 0.5));
      const fromRow = Math.max(0, Math.ceil(Math.min(v[a]!, v[b]!, v[c]!) - 0.5));
      const toRow = Math.min(rows - 1, Math.floor(Math.max(v[a]!, v[b]!, v[c]!) - 0.5));
      for (let row = fromRow; row <= toRow; row += 1) {
        for (let column = fromColumn; column <= toColumn; column += 1) {
          const [x, y] = [column + 0.5, row + 0.5];
          const wa = ((u[b]! - x) * (v[c]! - y) - (u[c]! - x) * (v[b]! - y)) / area;
          const wb = ((u[c]! - x) * (v[a]! - y) - (u[a]! - x) * (v[c]! - y)) / area;
          const wc = 1 - wa - wb;
          if (wa < -1e-9 || wb < -1e-9 || wc < -1e-9) continue;
          if (cut) {
            const position = wa * along[a]! + wb * along[b]! + wc * along[c]!;
            if (cut.keepPositiveSide ? position < cut.offset : position > cut.offset) continue;
          }
          const at = row * columns + column;
          const d = wa * depth[a]! + wb * depth[b]! + wc * depth[c]!;
          // Cut open, a part is first met at its far wall, from inside. Where that wall
          // touches the next part, the cut part is still the one seen.
          const wins = d > nearest[at]! + same || (d > nearest[at]! - same && away > facesAway[at]!);
          if (!wins) continue;
          nearest[at] = d;
          owner[at] = index + 1;
          facesAway[at] = away;
        }
      }
    }
  });

  const runs: string[] = [];
  for (let at = 0; at < owner.length; ) {
    let end = at + 1;
    while (end < owner.length && owner[end] === owner[at]) end += 1;
    runs.push(`${owner[at]}x${end - at}`);
    at = end;
  }
  return { ids: parts.map(({ componentId }) => componentId), cell, columns, runs: runs.join(" ") };
}

interface Decoded {
  owner: Uint32Array;
  rows: number;
  /** How many cells away the nearest cell with another owner is. */
  inside: Uint32Array;
}

const decodedMaps = new WeakMap<DrawingItemMap, Decoded>();

function decode(map: DrawingItemMap): Decoded {
  const known = decodedMaps.get(map);
  if (known) return known;
  const runs = map.runs.split(" ").map((run) => run.split("x").map(Number) as [number, number]);
  const { columns } = map;
  const owner = new Uint32Array(runs.reduce((sum, [, length]) => sum + length, 0));
  let at = 0;
  for (const [value, length] of runs) {
    owner.fill(value, at, at + length);
    at += length;
  }
  const rows = owner.length / columns;

  const inside = new Uint32Array(owner.length).fill(owner.length);
  const spread = (index: number, column: number, row: number, neighbours: readonly (readonly [number, number])[]) => {
    for (const [dx, dy] of neighbours) {
      const [x, y] = [column + dx, row + dy];
      const outside = x < 0 || y < 0 || x >= columns || y >= rows;
      const other = y * columns + x;
      const reach = outside || owner[other] !== owner[index] ? 1 : inside[other]! + 1;
      if (reach < inside[index]!) inside[index] = reach;
    }
  };
  const before = [[-1, 0], [0, -1], [-1, -1], [1, -1]] as const;
  const after = [[1, 0], [0, 1], [1, 1], [-1, 1]] as const;
  for (let i = 0; i < owner.length; i += 1) spread(i, i % columns, Math.floor(i / columns), before);
  for (let i = owner.length - 1; i >= 0; i -= 1) spread(i, i % columns, Math.floor(i / columns), after);

  const decoded = { owner, rows, inside };
  decodedMaps.set(map, decoded);
  return decoded;
}

/** The middle of a cell, in the view's own cached coordinates (Y runs from 0 up to -height). */
const cellCentre = ({ cell, columns }: DrawingItemMap, index: number): Point => ({
  x: ((index % columns) + 0.5) * cell,
  y: -(Math.floor(index / columns) + 0.5) * cell,
});

export interface ItemHit extends Point {
  viewId: string;
  componentId: string;
}

/** The component seen at a point of the sheet, or the closest one within `tolerance` mm. */
export function itemAt(views: readonly DrawingViewData[], point: Point, tolerance: number): ItemHit | null {
  let best: ItemHit | null = null;
  let bestDistance = tolerance;
  // The view drawn last lies on top.
  for (const view of [...views].reverse()) {
    const map = view.itemMap;
    if (!map) continue;
    const { owner, rows } = decode(map);
    const local = sheetPointToView(view, point);
    const [column, row] = [Math.floor(local.x / map.cell), Math.floor(-local.y / map.cell)];
    if (column >= 0 && row >= 0 && column < map.columns && row < rows && isViewPointVisible(view, local)) {
      const value = owner[row * map.columns + column]!;
      if (value) return { ...point, viewId: view.id, componentId: map.ids[value - 1]! };
    }
    const reach = Math.ceil(tolerance / view.scale / map.cell);
    for (let y = Math.max(0, row - reach); y <= Math.min(rows - 1, row + reach); y += 1) {
      for (let x = Math.max(0, column - reach); x <= Math.min(map.columns - 1, column + reach); x += 1) {
        const index = y * map.columns + x;
        const value = owner[index]!;
        if (!value) continue;
        const centre = cellCentre(map, index);
        const onSheet = viewPointToSheet(view, centre);
        const distance = Math.hypot(onSheet.x - point.x, onSheet.y - point.y);
        if (distance >= bestDistance || !isViewPointVisible(view, centre)) continue;
        bestDistance = distance;
        best = { ...onSheet, viewId: view.id, componentId: map.ids[value - 1]! };
      }
    }
  }
  return best;
}

/** Where to point at one of `componentIds` in this view: the spot furthest from any other
 * part, or `null` when none of them can be seen. */
export function clearestSpot(view: DrawingViewData, componentIds: readonly string[]): ItemHit | null {
  const map = view.itemMap;
  if (!map) return null;
  const { owner, inside } = decode(map);
  const wanted = new Set(componentIds);
  const values = new Set(map.ids.flatMap((id, index) => (wanted.has(id) ? [index + 1] : [])));
  let best = -1;
  for (let index = 0; index < owner.length; index += 1) {
    if (!values.has(owner[index]!) || (best >= 0 && inside[index]! <= inside[best]!)) continue;
    if (isViewPointVisible(view, cellCentre(map, index))) best = index;
  }
  if (best < 0) return null;
  return {
    ...viewPointToSheet(view, cellCentre(map, best)),
    viewId: view.id,
    componentId: map.ids[owner[best]! - 1]!,
  };
}
