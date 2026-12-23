import type { DrawingSheetData, DrawingViewData, ScreenAxis, StandardProjectionKind } from "@/types/document";

/**
 * Which way each drawing view looks at the model: the one place that decides it.
 *
 * The world is Y-up, as in the 3D view: Front looks at the XY plane, Top shows what is up
 * (+Y) and Right what is at +X. Seen from Front, the side views stand upright beside it and
 * Top and Bottom hinge on its upper and lower edge.
 */

export type Vector = [number, number, number];

/** The view's own axes in world space; `direction` points from the model to the viewer. */
export interface ViewAxes {
  xAxis: Vector;
  yAxis: Vector;
  direction: Vector;
}

/** The half of the model a section leaves, on one side of the plane `axis = offset`. */
export interface SectionCut {
  axis: "x" | "y" | "z";
  offset: number;
  keepPositiveSide: boolean;
}

const HALF = Math.SQRT1_2;
const THIRD = 1 / Math.sqrt(3);

const STANDARD: Record<StandardProjectionKind, ViewAxes> = {
  front: { xAxis: [1, 0, 0], yAxis: [0, 1, 0], direction: [0, 0, 1] },
  back: { xAxis: [-1, 0, 0], yAxis: [0, 1, 0], direction: [0, 0, -1] },
  top: { xAxis: [1, 0, 0], yAxis: [0, 0, -1], direction: [0, 1, 0] },
  bottom: { xAxis: [1, 0, 0], yAxis: [0, 0, 1], direction: [0, -1, 0] },
  right: { xAxis: [0, 0, -1], yAxis: [0, 1, 0], direction: [1, 0, 0] },
  left: { xAxis: [0, 0, 1], yAxis: [0, 1, 0], direction: [-1, 0, 0] },
  // From the front, top, right corner, like a new document in the 3D view.
  iso: {
    xAxis: [HALF, 0, -HALF],
    yAxis: [-HALF * THIRD, 2 * HALF * THIRD, -HALF * THIRD],
    direction: [THIRD, THIRD, THIRD],
  },
};

const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/**
 * The axes of a sheet's `slot` view when its main view shows the model from `main`. The main
 * view takes the place of Front and the others unfold from it, so with Top as the main view
 * the one to its right shows the model from the right with its back up. Isometric is always
 * the model's own; as the main view it has no sides to unfold, and the rest are the model's.
 */
export function viewAxes(slot: StandardProjectionKind, main: StandardProjectionKind = "front"): ViewAxes {
  if (slot === "front") return STANDARD[main];
  if (slot === "iso" || main === "iso") return STANDARD[slot];
  const base = STANDARD[main];
  const turn = ([x, y, z]: Vector) =>
    base.xAxis.map((_, i) => x * base.xAxis[i]! + y * base.yAxis[i]! + z * base.direction[i]!) as Vector;
  const { xAxis, yAxis, direction } = STANDARD[slot];
  return { xAxis: turn(xAxis), yAxis: turn(yAxis), direction: turn(direction) };
}

/** Whether a standard view looks straight at the model, so that a line on it is a plane. */
export function isSquareView(view: DrawingViewData, main: StandardProjectionKind | undefined): boolean {
  if (view.kind && view.kind !== "standard") return false;
  return view.projection !== "iso" && !(view.projection === "front" && main === "iso");
}

/** Drawings made before v0.41.0 have most of their views facing the wrong way. They don't
 * say which way their main view looks; Update Views draws them again and adds it. */
export const hasOldViewDirections = (sheet: DrawingSheetData): boolean =>
  sheet.views.length > 0 && !sheet.mainDirection;

/** The standard direction a view looks from, whichever way up it is. */
export function directionName({ direction }: ViewAxes): Exclude<StandardProjectionKind, "iso"> {
  const names = ["front", "back", "top", "bottom", "right", "left"] as const;
  return names.find((name) => STANDARD[name].direction.every((d, i) => Math.abs(d - direction[i]!) < 1e-9)) ?? "front";
}

const AXES = ["x", "y", "z"] as const;

/** The world axis a view's own axis runs along, and which way. */
function alongWorld(vector: Vector): { axis: SectionCut["axis"]; sign: 1 | -1 } {
  const index = vector.findIndex((component) => Math.abs(component) > 0.5);
  return { axis: AXES[index]!, sign: vector[index]! > 0 ? 1 : -1 };
}

/**
 * A line across a square view, as a cut through the model. `at` is measured along the view's
 * own x (a vertical line) or y axis; `keepIncreasing` keeps what lies further along it: to
 * the right of the line, or above it.
 */
export function cutThroughLine(
  axes: ViewAxes,
  line: { orientation: ScreenAxis; at: number; keepIncreasing: boolean },
): SectionCut {
  const { axis, sign } = alongWorld(line.orientation === "vertical" ? axes.xAxis : axes.yAxis);
  return { axis, offset: sign * line.at + 0, keepPositiveSide: line.keepIncreasing === sign > 0 };
}

/** The reverse of `cutThroughLine`: where a cut shows on a view, or `null` if the view looks
 * straight at the cut. */
export function lineOfCut(
  axes: ViewAxes,
  cut: SectionCut,
): { orientation: ScreenAxis; at: number; keepIncreasing: boolean } | null {
  for (const orientation of ["vertical", "horizontal"] as const) {
    const { axis, sign } = alongWorld(orientation === "vertical" ? axes.xAxis : axes.yAxis);
    if (axis !== cut.axis) continue;
    return { orientation, at: sign * cut.offset + 0, keepIncreasing: cut.keepPositiveSide === sign > 0 };
  }
  return null;
}

/**
 * How a section is seen: from the side that was cut away, straight at the cut, and turned as
 * its source view is, so that the two line up across the cutting line.
 */
export function sectionAxes(source: ViewAxes, cut: SectionCut): ViewAxes {
  const direction = AXES.map((axis) => (axis === cut.axis ? (cut.keepPositiveSide ? -1 : 1) : 0)) as Vector;
  return lineOfCut(source, cut)?.orientation === "horizontal"
    ? { xAxis: source.xAxis, yAxis: cross(direction, source.xAxis), direction }
    : { xAxis: cross(source.yAxis, direction), yAxis: source.yAxis, direction };
}
