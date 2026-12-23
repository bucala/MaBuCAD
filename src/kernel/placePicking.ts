import type { DrawingDimensionData, DrawingPlace, DrawingPlaceRef, DrawingPlaces, DrawingViewData } from "@/types/document";

import { arcSpan, degrees, onArc, shortTurn, type Arc } from "./dimensionShape";
import { isViewPointVisible, nearestPointOnSegment, nearestVertex, sheetPointToView, viewPointToSheet, type Point } from "./drawingGeometry";

/** Picking places on a drawing's views, finding them again, and measuring between them. */

/** A picked place, in sheet millimetres. */
export interface PickedPlace extends Point {
  viewId: string;
  /** Both ends of the edge the point is on. */
  line?: [Point, Point];
  /** The circle the point is on. */
  circle?: Point & { r: number; arc?: Arc };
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
    ...(place.ofRadius === undefined ? {} : { ofRadius: place.ofRadius }),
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
    ...(place.kind === "circle" ? { circle: { ...toSheet({ x, y }), r: r * view.scale, ...(place.arc ? { arc: place.arc } : {}) } } : {}),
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

/** Finds a stored place on its view as it is drawn now; `null` when it is gone from it. With
 * `whole` a circle counts as there when any of it shows, even if its centre doesn't. */
export function resolvePlace(view: DrawingViewData, ref: DrawingPlaceRef, whole = false): PickedPlace | null {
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
    const spot = whole && showsCircle(view, place) ? { x: place.at[0]!, y: place.at[1]! } : spotOn(view, place, ref.along);
    if (!spot) continue;
    const near = (place.near ?? []).filter((index) => ref.near.includes(names[index]!)).length;
    const score: [number, number, number] = [-near, faces.length, distance(spot, before)];
    const better = best && score.map((value, i) => value - best!.score[i]!).find((difference) => Math.abs(difference) > TIE);
    if (!best || (better ?? 0) < 0) best = { place, spot, score };
  }
  return best && picked(view, best.place, best.spot, ref.along);
}

function showsCircle(view: DrawingViewData, { kind, at, arc }: DrawingPlace): boolean {
  if (kind !== "circle") return false;
  const [x, y, r] = at as [number, number, number];
  const { start, span } = arc ? arcSpan(arc) : { start: 0, span: 2 * Math.PI };
  return Array.from({ length: 25 }, (_, i) => start + (span * i) / 24).some((angle) =>
    isViewPointVisible(view, { x: x + r * Math.cos(angle), y: y + r * Math.sin(angle) }),
  );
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

/** Whether `picked` is the circle picked before, or the centre it has in common with it. */
export function sameCircle({ circle }: PickedPlace, picked: PickedPlace): boolean {
  if (!circle || !picked.circle || distance(circle, picked.circle) > LEVEL) return false;
  return picked.ref?.along === undefined || Math.abs(circle.r - picked.circle.r) < LEVEL;
}

type Measured = Pick<DrawingDimensionData, "kind" | "x1" | "y1" | "x2" | "y2" | "value" | "rays" | "arc" | "diametral">;

/** Sheet mm below which two points are level, or the same. */
const LEVEL = 1e-3;
/** Sheet mm an edge must have for its direction to be known. */
const MIN_LINE = 0.5;

function footOn([a, b]: [Point, Point], point: Point): Point {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy);
  return between([a, b], t);
}

/** Whether `length` between two places is a diameter: they are opposite sides of the same
 * round face, and not of a cut that misses its axis. */
function isDiameter(a: DrawingPlaceRef | undefined, b: DrawingPlaceRef | undefined, length: number): boolean {
  if (!a?.ofRadius || !b?.ofRadius || a.side === b.side || a.part !== b.part) return false;
  return (
    [a, b].every(({ ofRadius }) => Math.abs(length - 2 * ofRadius!) < 1e-3) &&
    a.faces.some((face) => b.faces.some((other) => shares(face, other)))
  );
}

const edgeOf = ({ line }: PickedPlace) => (line && distance(...line) > MIN_LINE ? line : undefined);

/** Whether two directions are the same but for rounding. */
const parallel = (u: Point, v: Point) =>
  Math.abs(u.x * v.y - u.y * v.x) <= 1e-3 * Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y);

/**
 * The angle between two picked edges: the one on whose sides they were clicked or, with
 * `keep`, the one nearest to an earlier measurement. `null` when they are parallel.
 */
export function measureAngle(a: PickedPlace, b: PickedPlace, keep?: DrawingDimensionData["rays"]): Measured | null {
  const [lineA, lineB] = [edgeOf(a), edgeOf(b)];
  if (!lineA || !lineB) return null;
  const [u, v] = [lineA, lineB].map(([p, q]) => ({ x: q.x - p.x, y: q.y - p.y })) as [Point, Point];
  if (parallel(u, v)) return null;
  const t = ((lineB[0].x - lineA[0].x) * v.y - (lineB[0].y - lineA[0].y) * v.x) / (u.x * v.y - u.y * v.x);
  const corner = { x: lineA[0].x + u.x * t, y: lineA[0].y + u.y * t };

  const ray = (line: [Point, Point], way: Point, clicked: Point, earlier?: number) => {
    const length = Math.hypot(way.x, way.y);
    const along = (point: Point) => ((point.x - corner.x) * way.x + (point.y - corner.y) * way.y) / length;
    const [near, far] = line.map(along) as [number, number];
    const angle = Math.atan2(way.y, way.x);
    const click = along(clicked);
    const sign =
      earlier === undefined ? (Math.abs(click) > MIN_LINE ? click : near + far) : Math.cos(angle - earlier);
    return sign >= 0
      ? { angle, near, far }
      : { angle: Math.atan2(-way.y, -way.x), near: 0 - far, far: 0 - near };
  };
  const rays = [ray(lineA, u, a, keep?.[0].angle), ray(lineB, v, b, keep?.[1].angle)] as const;
  const value = degrees(shortTurn(rays[0].angle, rays[1].angle));
  return { kind: "angle", x1: corner.x, y1: corner.y, x2: corner.x, y2: corner.y, value, rays: [...rays] };
}

/** The size of a picked circle: a radius up to half of one, otherwise a diameter. */
export function measureCircle(place: PickedPlace, scale: number, keep?: DrawingDimensionData["kind"]): Measured | null {
  if (!place.circle) return null;
  const { x, y, r, arc } = place.circle;
  const kind = keep ?? (arc && arcSpan(arc).span <= Math.PI + 1e-3 ? "radius" : "diameter");
  return { kind, x1: x, y1: y, x2: x + r, y2: y, value: ((kind === "diameter" ? 2 : 1) * r) / scale, arc };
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
  const [lineA, lineB] = [edgeOf(a), edgeOf(b)];
  let [from, to]: [Point, Point] = [a, b];
  if (lineA && lineB) {
    const [u, v] = [lineA, lineB].map(([p, q]) => ({ x: q.x - p.x, y: q.y - p.y })) as [Point, Point];
    if (!parallel(u, v)) return null;
  }
  if (lineA) from = footOn(lineA, b);
  else if (lineB) to = footOn(lineB, a);

  const [dx, dy] = [Math.abs(to.x - from.x), Math.abs(to.y - from.y)];
  if (Math.max(dx, dy) < LEVEL) return null;
  const level = dy < LEVEL ? "horizontal" : dx < LEVEL ? "vertical" : "linear";
  const kind = lineA || lineB || keep === "linear" ? level : keep;
  const length = kind === "horizontal" ? dx : kind === "vertical" ? dy : Math.hypot(dx, dy);
  if (length < LEVEL) return null;
  const value = length / scale;
  const diametral = isDiameter(a.ref, b.ref, value) || undefined;
  return { kind, x1: from.x, y1: from.y, x2: to.x, y2: to.y, value, diametral };
}
