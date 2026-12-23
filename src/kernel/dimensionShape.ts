import type { DrawingDimensionData, DrawingRay } from "@/types/document";

import type { Point } from "./drawingGeometry";

/** What a drawing dimension looks like: its lines, arrows, and where its value stands. */

const TURN = 2 * Math.PI;

/** How far to turn clockwise on the sheet from one angle to another, 0 to 2π. */
export const turnFrom = (start: number, end: number) => (((end - start) % TURN) + TURN) % TURN;

/** The same the shorter way round, −π to π. */
export const shortTurn = (start: number, end: number) => {
  const turn = turnFrom(start, end);
  return turn > Math.PI ? turn - TURN : turn;
};

/** Start, middle and end of a part circle, as angles. */
export type Arc = [number, number, number];

/** An arc's first angle clockwise, and how far it goes from there. */
export function arcSpan([a, m, b]: Arc): { start: number; span: number } {
  const forward = turnFrom(a, m) < turnFrom(a, b);
  const [start, end] = forward ? [a, b] : [b, a];
  return { start, span: turnFrom(start, end) };
}

const SLACK = 1e-4;

/** Whether an angle lies on a part circle; a whole circle has no `arc`. */
export function onArc(angle: number, arc: Arc | undefined): boolean {
  if (!arc) return true;
  const { start, span } = arcSpan(arc);
  return turnFrom(start - SLACK, angle) <= span + 2 * SLACK;
}

/** `angle`, or the end of the arc nearest to it. */
function ontoArc(angle: number, arc: Arc | undefined): number {
  if (!arc || onArc(angle, arc)) return angle;
  const [a, , b] = arc;
  return Math.abs(shortTurn(a, angle)) <= Math.abs(shortTurn(b, angle)) ? a : b;
}

export interface Arrow {
  tip: Point;
  /** Unit vector from the tip along the arrow's body. */
  back: Point;
}

export interface DimensionShape {
  extensions: [Point, Point][];
  lines: [Point, Point][];
  /** Path of an angle's curved dimension lines. */
  arc?: string;
  arrows: Arrow[];
  label: Point;
}

const from = (origin: Point, angle: number, distance: number): Point => ({
  x: origin.x + Math.cos(angle) * distance,
  y: origin.y + Math.sin(angle) * distance,
});
const toward = (angle: number): Point => ({ x: Math.cos(angle), y: Math.sin(angle) });

/** Sheet mm of radius from which arrows fit inside a circle. */
const ROOM_FOR_ARROWS = 6;
/** Sheet mm of arc below which an angle's arrows point at it from outside. */
const TIGHT_ARC = 14;
const TAIL = 5;

export function dimensionShape(dimension: DrawingDimensionData): DimensionShape {
  const { kind, x1, y1, x2, y2, offsetX, offsetY } = dimension;
  const origin = { x: x1, y: y1 };
  const reach = Math.hypot(offsetX, offsetY);
  const heading = Math.atan2(offsetY, offsetX);

  if (kind === "radius" || kind === "diameter") {
    const radius = Math.hypot(x2 - x1, y2 - y1);
    const angle = ontoArc(heading, dimension.arc);
    const [out, back] = [toward(angle), toward(angle + Math.PI)];
    const [tip, label] = [from(origin, angle, radius), from(origin, angle, reach)];
    const shape = { extensions: [], label };
    if (radius < ROOM_FOR_ARROWS) {
      return { ...shape, lines: [[tip, reach > radius ? label : origin]], arrows: [{ tip, back: reach > radius ? out : back }] };
    }
    if (kind === "radius") {
      return reach > radius
        ? { ...shape, lines: [[tip, label]], arrows: [{ tip, back: out }] }
        : { ...shape, lines: [[origin, tip]], arrows: [{ tip, back }] };
    }
    const across = onArc(angle + Math.PI, dimension.arc);
    const far = from(origin, angle, -radius);
    return {
      ...shape,
      lines: [[across ? far : origin, reach > radius ? label : tip]],
      arrows: [{ tip, back }, ...(across ? [{ tip: far, back: out }] : [])],
    };
  }

  if (kind === "angle" && dimension.rays) {
    const [a, b] = dimension.rays;
    const sweep = shortTurn(a.angle, b.angle);
    const sign = Math.sign(sweep) || 1;
    const tight = Math.abs(sweep) * reach < TIGHT_ARC;
    const piece = (start: number, end: number) => {
      const [p, q] = [from(origin, start, reach), from(origin, end, reach)];
      return `M ${p.x} ${p.y} A ${reach} ${reach} 0 0 ${end > start ? 1 : 0} ${q.x} ${q.y}`;
    };
    const end = a.angle + sweep;
    const tail = (sign * TAIL) / Math.max(reach, TAIL);
    const pieces = [piece(a.angle, end), ...(tight ? [piece(a.angle, a.angle - tail), piece(end, end + tail)] : [])];
    const inward = tight ? -sign : sign;
    return {
      extensions: [a, b].flatMap(({ angle, near, far }): [Point, Point][] =>
        reach > far
          ? [[from(origin, angle, Math.max(far, 0)), from(origin, angle, reach)]]
          : reach < near
            ? [[from(origin, angle, near), from(origin, angle, reach)]]
            : [],
      ),
      lines: [],
      arc: pieces.join(" "),
      arrows: [
        { tip: from(origin, a.angle, reach), back: toward(a.angle + (inward * Math.PI) / 2) },
        { tip: from(origin, end, reach), back: toward(end - (inward * Math.PI) / 2) },
      ],
      label: from(origin, heading, reach),
    };
  }

  const p = { x: x1 + offsetX, y: y1 + offsetY };
  // A horizontal or vertical dimension stays so when the points it measures are not level.
  const q = { x: (kind === "vertical" ? x1 : x2) + offsetX, y: (kind === "horizontal" ? y1 : y2) + offsetY };
  const length = Math.max(Math.hypot(q.x - p.x, q.y - p.y), 1e-6);
  const [dx, dy] = [(q.x - p.x) / length, (q.y - p.y) / length];
  return {
    extensions: [
      [{ x: x1, y: y1 }, p],
      [{ x: x2, y: y2 }, q],
    ],
    lines: [[p, q]],
    arrows: [
      { tip: p, back: { x: dx, y: dy } },
      { tip: q, back: { x: -dx, y: -dy } },
    ],
    label: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 },
  };
}

const flipped = ({ angle, near, far }: DrawingRay): DrawingRay => ({
  angle: angle > 0 ? angle - Math.PI : angle + Math.PI,
  near: 0 - far,
  far: 0 - near,
});

export const degrees = (radians: number) => (Math.abs(radians) * 180) / Math.PI;

/** What changes when a dimension's value is dragged to `offset`. An angle becomes the one
 * its value was put into, of the four between its two edges. */
export function movedTo(dimension: DrawingDimensionData, offsetX: number, offsetY: number): Partial<DrawingDimensionData> {
  const heading = Math.atan2(offsetY, offsetX);
  if (dimension.kind === "radius" || dimension.kind === "diameter") {
    const { x, y } = from({ x: 0, y: 0 }, ontoArc(heading, dimension.arc), Math.hypot(offsetX, offsetY));
    return { offsetX: x, offsetY: y };
  }
  if (dimension.kind !== "angle" || !dimension.rays) return { offsetX, offsetY };
  const [a, b] = dimension.rays;
  for (const first of [a, flipped(a)]) {
    for (const second of [b, flipped(b)]) {
      const sweep = shortTurn(first.angle, second.angle);
      const at = shortTurn(first.angle, heading);
      if (at * sweep >= 0 && Math.abs(at) <= Math.abs(sweep)) {
        // A lost angle keeps the value it had.
        return { offsetX, offsetY, rays: [first, second], ...(dimension.lost ? {} : { value: degrees(sweep) }) };
      }
    }
  }
  return { offsetX, offsetY };
}

/** Sheet mm from what is measured to a new dimension's value. */
const DISTANCE = 8;

/** Where the value of a new angle, radius or diameter goes. */
export function firstOffset({
  kind,
  x1,
  x2,
  arc,
  rays,
}: Pick<DrawingDimensionData, "kind" | "x1" | "x2" | "arc" | "rays">): { offsetX: number; offsetY: number } {
  let [angle, reach] = [arc ? arc[1] : -Math.PI / 4, Math.abs(x2 - x1) + DISTANCE + 2];
  if (kind === "angle" && rays) {
    const [a, b] = rays;
    const sweep = shortTurn(a.angle, b.angle);
    angle = a.angle + sweep / 2;
    const [near, far] = [Math.max(a.near, b.near, 0), Math.min(a.far, b.far)];
    const middle = (near + far) / 2;
    const outside = Math.max(a.far, b.far) + DISTANCE;
    reach = far - near > 20 && middle > 14 ? middle : outside;
    // Far enough out for the value to fit between its two lines.
    reach = Math.max(reach, Math.min(TIGHT_ARC / Math.abs(sweep), outside + 30));
  }
  return { offsetX: Math.cos(angle) * reach, offsetY: Math.sin(angle) * reach };
}

/** Moves the value along when what it belongs to was measured anew. */
export function keptOffset(
  before: DrawingDimensionData,
  after: Pick<DrawingDimensionData, "x1" | "y1" | "x2" | "y2" | "rays">,
): { offsetX: number; offsetY: number } {
  const { offsetX, offsetY } = before;
  const [reach, heading] = [Math.hypot(offsetX, offsetY), Math.atan2(offsetY, offsetX)];
  if (before.rays && after.rays) {
    const [was, is] = [before.rays, after.rays].map(([a, b]) => ({ start: a.angle, sweep: shortTurn(a.angle, b.angle) }));
    const angle = is!.start + (shortTurn(was!.start, heading) / was!.sweep) * is!.sweep;
    return { offsetX: Math.cos(angle) * reach, offsetY: Math.sin(angle) * reach };
  }
  const [was, is] = [before, after].map(({ x1, y1, x2, y2 }) => Math.hypot(x2 - x1, y2 - y1)) as [number, number];
  const next = reach > was ? reach + is - was : (reach / was) * is;
  return { offsetX: Math.cos(heading) * next, offsetY: Math.sin(heading) * next };
}

/** A dimension's number as it is written: `R5.00`, `⌀10.00`, `45°`. */
export function dimensionText({ kind, diametral }: Pick<DrawingDimensionData, "kind" | "diametral">, value: number): string {
  if (kind === "angle") return `${Number(value.toFixed(2))}°`;
  return `${kind === "radius" ? "R" : kind === "diameter" || diametral ? "⌀" : ""}${value.toFixed(2)}`;
}
