import { clearestSpot, itemAt } from "@/kernel/itemMap";
import type { DrawingBalloonData, DrawingItem, DrawingViewData } from "@/types/document";

/** Item balloons: numbers on a drawing's views that point at the parts of its assembly. */

export const BALLOON_RADIUS = 5;
/** Between a view's outline and the balloons beside it, and between neighbouring balloons. */
const VIEW_CLEARANCE = 15;
const SPACING = BALLOON_RADIUS * 2 + 2;

export type NewBalloon = Omit<DrawingBalloonData, "id">;

/** The number a balloon shows: its part's line in the parts list. `null` once the assembly
 * no longer has the component it was attached to. */
export function balloonNumber(items: readonly DrawingItem[] | undefined, componentId: string): number | null {
  const index = items?.findIndex((item) => item.componentIds.includes(componentId)) ?? -1;
  return index < 0 ? null : index + 1;
}

/**
 * One balloon for every part that has none yet and can be seen in `view`, in a column on
 * the side the part is nearer to. `hidden` counts the parts still without a number.
 */
export function autoBalloons(
  view: DrawingViewData,
  items: readonly DrawingItem[],
  existing: readonly DrawingBalloonData[],
  sheet: { width: number; height: number },
): { balloons: NewBalloon[]; hidden: number } {
  const numbered = new Set(existing.map(({ componentId }) => balloonNumber(items, componentId)));
  const open = items.filter((_, index) => !numbered.has(index + 1));
  const spots = open.flatMap(({ componentIds }) => clearestSpot(view, componentIds) ?? []);

  const halfWidth = (view.width * view.scale) / 2;
  const balloons = ([-1, 1] as const).flatMap((side) => {
    const column = spots.filter(({ x }) => (x < view.x ? -1 : 1) === side).sort((a, b) => a.y - b.y);
    const edge = BALLOON_RADIUS * 3;
    const labelX = Math.min(sheet.width - edge, Math.max(edge, view.x + side * (halfWidth + VIEW_CLEARANCE)));
    // As level with its part as the balloons above allow, then moved up as a whole if the
    // last one ran past where it wanted to be.
    const levels: number[] = [];
    let last = -Infinity;
    for (const { y } of column) levels.push((last = Math.max(y, last + SPACING)));
    const overrun = column.length > 0 ? (last - column[column.length - 1]!.y) / 2 : 0;
    const belowSheet = Math.max(0, last - overrun - (sheet.height - edge));
    const lift = Math.min(overrun + belowSheet, (levels[0] ?? edge) - edge);
    return column.map(({ x, y, componentId }, index) => ({
      parentViewId: view.id,
      componentId,
      anchorX: x,
      anchorY: y,
      labelX,
      labelY: levels[index]! - lift,
    }));
  });
  return { balloons, hidden: open.length - spots.length };
}

/** Points every balloon at its part again after the views were redrawn, if it moved away. */
export function reattachBalloons(
  balloons: readonly DrawingBalloonData[],
  views: readonly DrawingViewData[],
): DrawingBalloonData[] {
  return balloons.map((balloon) => {
    const view = views.find(({ id }) => id === balloon.parentViewId);
    if (!view?.itemMap) return balloon;
    const seen = itemAt([view], { x: balloon.anchorX, y: balloon.anchorY }, 0);
    if (seen?.componentId === balloon.componentId) return balloon;
    const spot = clearestSpot(view, [balloon.componentId]);
    return spot ? { ...balloon, anchorX: spot.x, anchorY: spot.y } : balloon;
  });
}
