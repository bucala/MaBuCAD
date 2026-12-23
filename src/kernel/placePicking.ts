import type { DrawingDimensionData, DrawingPlace, DrawingPlaceRef, DrawingPlaces, DrawingViewData } from "@/types/document";

import { isViewPointVisible, nearestPointOnSegment, nearestVertex, sheetPointToView, viewPointToSheet, type Point } from "./drawingGeometry";

/** Picking places on a drawing's views, finding them again, and measuring between them. */

/** A picked place, in sheet millimetres. */
export interface PickedPlace extends Point {
  viewId: string;
  /** Both ends of the edge the point is on. */
  line?: [Point, Point];
  /** The circle the point is on. */
  circle?: Point & { r: number };
  /** Absent when the drawn line there is no known place on the model. */
  ref?: DrawingPlaceRef;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const between = ([a, b]: [Point, Point], t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

const isPoint = ({ kind }: DrawingPlace) => kind === "corner" || kind === "rim" || kind === "cut";
const lineOf = ({ at }: DrawingPlace): [Point, Point] => [
  { x: at[0]!, y: at[1]! },
  { x: at[2]!, y: at[3]! },
];

/** Whether an angle lies on a part circle that goes from one angle through another to a third. */
function onArc(angle: number, arc: DrawingPlace["arc"]): boolean {
  if (!arc) return true;
  const turn = 2 * Math.PI;
  const from = (start: number, end: number) => (((end - start) % turn) + turn) % turn;
  const [a, m, b] = arc;
  const forward = from(a, m) < from(a, b);
  const [first, last] = forward ? [a, b] : [b, a];
  const slack = 1e-4;
  return from(first - slack, angle) <= from(first, last) + 2 * slack;
}

/** The spot on a place nearest to `point`, both in the view's own coordinates. */
function nearestOn(place: DrawingPlace, point: Point): { spot: Point; along?: number } | null {
  const [x, y, r] = place.at as [number, number, number];
  if (isPoint(place)) return { spot: { x, y } };
  if (place.kind === "circle") {
    const along = Math.atan2(point.y - y, point.x - x);
    return onArc(along, place.arc) ? { spot: { x: x + r * Math.cos(along), y: y + r * Math.sin(along) }, along } : null;
  }
  const [a, b] = lineOf(place);
  const spot = nearestPointOnSegment(a, b, point);
  return { spot, along: distance(a, spot) / distance(a, b) };
}

function refTo(places: DrawingPlaces, place: DrawingPlace, spot: Point, along?: number): DrawingPlaceRef | undefined {
  const named = (indices: readonly number[]) => indices.map((index) => places.names[index]!);
  const faces = place.faces.map(named);
  if (faces.length === 0 || faces.some((names) => names.length === 0)) return undefined;
  return {
    kind: place.kind,
    faces,
    near: named(place.near ?? []),
    ...(place.side ? { side: place.side } : {}),
    ...(place.part === undefined ? {} : { part: places.names[place.part] }),
    point: [spot.x + places.origin[0], places.origin[1] - spot.y],
    ...(along === undefined ? {} : { along }),
  };
}

function picked(view: DrawingViewData, place: DrawingPlace, spot: Point, along?: number): PickedPlace {
  const toSheet = (point: Point) => viewPointToSheet(view, point);
  const [x, y, r] = place.at as [number, number, number];
  return {
    ...toSheet(spot),
    viewId: view.id,
    ...(place.kind === "circle" ? { circle: { ...toSheet({ x, y }), r: r * view.scale } } : {}),
    ...(place.kind === "circle" || isPoint(place) ? {} : { line: lineOf(place).map(toSheet) as [Point, Point] }),
    ref: refTo(view.places!, place, spot, along),
  };
}

/** Of spots equally far, the first wins: places come nearest to the viewer first. */
const TIE = 1e-4;

/**
 * The place nearest to `point` on any view, or on `onlyViewId`. A corner or a centre wins
 * over the edges running past it once the click is within half the tolerance of it.
 */
export function pickPlace(
  views: readonly DrawingViewData[],
  point: Point,
  tolerance: number,
  onlyViewId?: string,
): PickedPlace | null {
  let best: { view: DrawingViewData; place: DrawingPlace; spot: Point; along?: number } | null = null;
  let bestDistance = tolerance + tolerance;
  const shown = views.filter((view) => !onlyViewId || view.id === onlyViewId);

  for (const view of shown) {
    if (!view.places) continue;
    const local = sheetPointToView(view, point);
    const consider = (place: DrawingPlace, spot: Point, along?: number) => {
      const away = distance(local, spot) * view.scale;
      if (away > tolerance) return;
      const isSpot = isPoint(place) || (place.kind === "circle" && along === undefined);
      // Behind every close spot come the lines, then the spots further away.
      const rank = isSpot && away <= tolerance / 2 ? away - tolerance : away;
      if (rank < bestDistance - TIE && isViewPointVisible(view, spot)) {
        bestDistance = rank;
        best = { view, place, spot, along };
      }
    };
    for (const place of view.places.list) {
      if (place.kind === "circle") consider(place, { x: place.at[0]!, y: place.at[1]! });
      const near = nearestOn(place, local);
      if (near) consider(place, near.spot, near.along);
    }
  }
  if (best) {
    const { view, place, spot, along } = best as NonNullable<typeof best>;
    return picked(view, place, spot, along);
  }
  // Curves with no name of their own, and views from before places were known.
  return nearestVertex([...shown], point, tolerance);
}

/** The place exactly at a point of the view's own coordinates. */
export function placeAt(view: DrawingViewData, point: Point): PickedPlace | null {
  const list = view.places?.list ?? [];
  const EXACT = 2e-3;
  const spots = list.find(
    (place) => (isPoint(place) || place.kind === "circle") && distance({ x: place.at[0]!, y: place.at[1]! }, point) < EXACT,
  );
  if (spots) return picked(view, spots, { x: spots.at[0]!, y: spots.at[1]! });
  for (const place of list) {
    const near = nearestOn(place, point);
    if (near && distance(near.spot, point) < EXACT) return picked(view, place, near.spot, near.along);
  }
  return null;
}

const shares = (a: readonly string[], b: readonly string[]) => a.some((name) => b.includes(name));

/** Whether every one of `wanted` is a different one of `faces`. */
function madeBy(wanted: readonly string[][], faces: readonly string[][]): boolean {
  if (wanted.length === 0) return true;
  const [first, ...rest] = wanted as [string[], ...string[][]];
  return faces.some((face, i) => shares(first, face) && madeBy(rest, faces.filter((_, j) => j !== i)));
}

/** Finds a stored place on its view as it is drawn now; `null` when it is gone from it. */
export function resolvePlace(view: DrawingViewData, ref: DrawingPlaceRef): PickedPlace | null {
  const { places } = view;
  if (!places) return null;
  const { names, list, origin } = places;
  const before = { x: ref.point[0] - origin[0], y: origin[1] - ref.point[1] };
  let best: { place: DrawingPlace; spot: Point; score: [number, number, number] } | null = null;

  for (const place of list) {
    if (place.kind !== ref.kind || place.side !== ref.side) continue;
    if ((place.part === undefined ? undefined : names[place.part]) !== ref.part) continue;
    // A corner may have gained a face; an edge between other faces is another edge.
    if (place.kind === "corner" ? place.faces.length < ref.faces.length : place.faces.length !== ref.faces.length) continue;
    const faces = place.faces.map((face) => face.map((index) => names[index]!));
    if (!madeBy(ref.faces, faces)) continue;
    const spot = spotOn(view, place, ref.along);
    if (!spot) continue;
    const near = (place.near ?? []).filter((index) => ref.near.includes(names[index]!)).length;
    const score: [number, number, number] = [-near, faces.length, distance(spot, before)];
    const better = best && score.map((value, i) => value - best!.score[i]!).find((difference) => Math.abs(difference) > TIE);
    if (!best || (better ?? 0) < 0) best = { place, spot, score };
  }
  return best && picked(view, best.place, best.spot, ref.along);
}

/** The point `along` a place, or the nearest to it that the view's crop or break leaves. */
function spotOn(view: DrawingViewData, place: DrawingPlace, along?: number): Point | null {
  const [x, y, r] = place.at as [number, number, number];
  if (isPoint(place) || along === undefined) return isViewPointVisible(view, { x, y }) ? { x, y } : null;
  if (place.kind === "circle") {
    const spot = { x: x + r * Math.cos(along), y: y + r * Math.sin(along) };
    return onArc(along, place.arc) && isViewPointVisible(view, spot) ? spot : null;
  }
  const line = lineOf(place);
  const steps = [along, ...Array.from({ length: 41 }, (_, i) => i / 40).sort((a, b) => Math.abs(a - along) - Math.abs(b - along))];
  const visible = steps.find((t) => isViewPointVisible(view, between(line, t)));
  return visible === undefined ? null : between(line, visible);
}

/** A circle is measured from its centre, wherever it was clicked. */
export function centred(place: PickedPlace): PickedPlace {
  if (!place.circle) return place;
  const { x, y } = place.circle;
  return { ...place, x, y, ref: place.ref && { ...place.ref, along: undefined } };
}

type Measured = Pick<DrawingDimensionData, "kind" | "x1" | "y1" | "x2" | "y2" | "value">;

/** Sheet mm below which two points are level, or the same. */
const LEVEL = 1e-3;
/** Sheet mm an edge must have for its direction to be known. */
const MIN_LINE = 0.5;

function footOn([a, b]: [Point, Point], point: Point): Point {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy);
  return between([a, b], t);
}

/**
 * The dimension between two picked places of a view: from an edge, the distance square to
 * it; between points, the straight distance, or with `keep` the horizontal or vertical one
 * they were first dimensioned by. `null` when there is no such distance: the places are the
 * same, or the edges are not parallel.
 */
export function measureBetween(
  a: PickedPlace,
  b: PickedPlace,
  scale: number,
  keep: DrawingDimensionData["kind"] = "linear",
): Measured | null {
  const edge = (place: PickedPlace) => (place.line && distance(...place.line) > MIN_LINE ? place.line : undefined);
  const [lineA, lineB] = [edge(a), edge(b)];
  let [from, to]: [Point, Point] = [a, b];
  if (lineA && lineB) {
    const [u, v] = [lineA, lineB].map(([p, q]) => ({ x: q.x - p.x, y: q.y - p.y })) as [Point, Point];
    if (Math.abs(u.x * v.y - u.y * v.x) > 1e-3 * Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y)) return null;
  }
  if (lineA) from = footOn(lineA, b);
  else if (lineB) to = footOn(lineB, a);

  const [dx, dy] = [Math.abs(to.x - from.x), Math.abs(to.y - from.y)];
  if (Math.max(dx, dy) < LEVEL) return null;
  const level = dy < LEVEL ? "horizontal" : dx < LEVEL ? "vertical" : "linear";
  const kind = lineA || lineB || keep === "linear" ? level : keep;
  const length = kind === "horizontal" ? dx : kind === "vertical" ? dy : Math.hypot(dx, dy);
  if (length < LEVEL) return null;
  return { kind, x1: from.x, y1: from.y, x2: to.x, y2: to.y, value: length / scale };
}
