export interface Point2D {
  x: number;
  y: number;
}

/** One cubic Bézier span; it starts where the previous span ended. */
export interface BezierSpan {
  c1: Point2D;
  c2: Point2D;
  to: Point2D;
}

/**
 * The exact curve the viewport draws for a sketch spline, as cubic Bézier spans.
 *
 * The viewport uses three.js's `CatmullRomCurve3` (open, centripetal). Each of its segments
 * is a cubic polynomial, so it converts to a Bézier span without approximation — which is
 * what lets the kernel build a profile from the same curve the user sees instead of a
 * different interpolation through the same points.
 */
export function splineSpans(points: readonly Point2D[]): BezierSpan[] {
  if (points.length < 2) return [];
  const at = (index: number): Point2D => {
    if (index < 0) return extrapolate(points[0]!, points[1]!);
    if (index >= points.length) return extrapolate(points[points.length - 1]!, points[points.length - 2]!);
    return points[index]!;
  };

  const spans: BezierSpan[] = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);

    // Same knot spacing and repeated-point guards as three.js.
    let dt0 = Math.sqrt(Math.hypot(p1.x - p0.x, p1.y - p0.y));
    let dt1 = Math.sqrt(Math.hypot(p2.x - p1.x, p2.y - p1.y));
    let dt2 = Math.sqrt(Math.hypot(p3.x - p2.x, p3.y - p2.y));
    if (dt1 < 1e-4) dt1 = 1;
    if (dt0 < 1e-4) dt0 = dt1;
    if (dt2 < 1e-4) dt2 = dt1;

    const tangents = (a: number, b: number, c: number, d: number): [number, number] => [
      ((b - a) / dt0 - (c - a) / (dt0 + dt1) + (c - b) / dt1) * dt1,
      ((c - b) / dt1 - (d - b) / (dt1 + dt2) + (d - c) / dt2) * dt1,
    ];
    const [startX, endX] = tangents(p0.x, p1.x, p2.x, p3.x);
    const [startY, endY] = tangents(p0.y, p1.y, p2.y, p3.y);

    spans.push({
      c1: { x: p1.x + startX / 3, y: p1.y + startY / 3 },
      c2: { x: p2.x - endX / 3, y: p2.y - endY / 3 },
      to: { x: p2.x, y: p2.y },
    });
  }
  return spans;
}

/** `end` reflected away from `next`: the phantom control point beyond an open end. */
function extrapolate(end: Point2D, next: Point2D): Point2D {
  return { x: 2 * end.x - next.x, y: 2 * end.y - next.y };
}

/** Points along a chain of spans, excluding `from` and including the final end point. */
export function sampleSpans(from: Point2D, spans: readonly BezierSpan[], perSpan = 12): Point2D[] {
  const samples: Point2D[] = [];
  let start = from;
  for (const { c1, c2, to } of spans) {
    for (let step = 1; step <= perSpan; step += 1) {
      const t = step / perSpan;
      const s = 1 - t;
      const blend = (a: number, b: number, c: number, d: number) =>
        s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d;
      samples.push({ x: blend(start.x, c1.x, c2.x, to.x), y: blend(start.y, c1.y, c2.y, to.y) });
    }
    start = to;
  }
  return samples;
}
