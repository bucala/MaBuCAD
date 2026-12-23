import { nearestVertex, sheetPointToView, type Point } from "@/kernel/drawingGeometry";
import { keptOffset } from "@/kernel/dimensionShape";
import { centred, measureAngle, measureBetween, measureCircle, placeAt, resolvePlace, type PickedPlace } from "@/kernel/placePicking";
import type { DrawingAttachment, DrawingDimensionData, DrawingPlaceRef, DrawingSheetData, DrawingViewData } from "@/types/document";

import { holeTargetSheetPoint } from "./holeCallout";

/**
 * Makes annotations follow the model after its views were drawn again: each finds the place
 * it is attached to, dimensions are measured anew, and one whose place is gone is marked as
 * lost rather than left showing a value that may no longer be true.
 *
 * Annotations from before places were known are attached here to whatever place is still
 * exactly where they point.
 */

interface ViewPair {
  before: DrawingViewData;
  after: DrawingViewData;
  /** From the old view's coordinates to the new one's; `null` if the view has turned. */
  shift: Point | null;
  /** The view shows just what it did, so nothing on it can have become wrong. */
  same: boolean;
}

/** The place found, `lost` when it is gone, `free` when there was none to follow. */
type Followed = { place: PickedPlace; adopted: boolean } | "lost" | "free";

type Leader = DrawingAttachment & {
  parentViewId?: string;
  anchorX: number;
  anchorY: number;
  labelX: number;
  labelY: number;
};

/** `placed` is the sheet with its new views, its annotations already carried along with any
 * view that moved; `turned` tells that the views now face another way than in `before`. */
export function reattachAnnotations(
  before: DrawingSheetData,
  placed: DrawingSheetData,
  turned: boolean,
): { sheet: DrawingSheetData; lost: number } {
  const pairs = new Map<string, ViewPair>();
  for (const after of placed.views) {
    const old = before.views.find(({ id }) => id === after.id);
    if (!old || !after.places) continue;
    const sameLines =
      String(old.visiblePaths) === String(after.visiblePaths) && String(old.hiddenPaths) === String(after.hiddenPaths);
    const [from, to] = [originOf(old, before.views), after.places.origin];
    const window = ({ detailOf, cropOf, brokenOf }: DrawingViewData) => JSON.stringify([detailOf, cropOf, brokenOf]);
    pairs.set(after.id, {
      before: old,
      after,
      shift: sameLines ? { x: 0, y: 0 } : turned || !from ? null : { x: from[0] - to[0], y: to[1] - from[1] },
      same: sameLines && window(old) === window(after),
    });
  }
  let lost = 0;

  const follow = (pair: ViewPair, ref: DrawingPlaceRef | null | undefined, was: Point): Followed => {
    if (ref) {
      const place = resolvePlace(pair.after, ref);
      return place ? { place, adopted: false } : "lost";
    }
    const local = sheetPointToView(pair.before, was);
    const place = pair.shift && placeAt(pair.after, { x: local.x + pair.shift.x, y: local.y + pair.shift.y });
    if (place?.ref) return { place, adopted: true };
    if (pair.same || !nearestVertex([pair.before], was, 0.05)) return "free";
    return "lost";
  };

  const leaders = <T extends Leader>(
    items: T[] | undefined,
    old: T[] | undefined,
    more?: (item: T, view: DrawingViewData) => T | null,
  ) =>
    items?.map((item, index): T => {
      const pair = pairs.get(item.parentViewId ?? "");
      if (!pair) return item;
      const { anchorX, anchorY } = old![index]!;
      const found = follow(pair, item.place, { x: anchorX, y: anchorY });
      if (found === "free") return item;
      const moved: T | null = found === "lost" ? null : {
        ...item,
        anchorX: found.place.x,
        anchorY: found.place.y,
        labelX: item.labelX + found.place.x - item.anchorX,
        labelY: item.labelY + found.place.y - item.anchorY,
        place: found.place.ref,
        lost: undefined,
      };
      const next = moved && more ? more(moved, pair.after) : moved;
      if (!next) lost += 1;
      return next ?? { ...item, lost: true };
    });

  const dimensions = placed.dimensions?.map((dimension, index) => {
    const pair = pairs.get(dimension.parentViewId ?? "");
    if (!pair) return dimension;
    const old = before.dimensions![index]!;
    if (dimension.kind === "angle" || dimension.kind === "radius" || dimension.kind === "diameter") {
      const [first, second] = dimension.ends ?? [];
      const whole = dimension.kind !== "angle";
      const a = first && resolvePlace(pair.after, first, whole);
      const b = second && resolvePlace(pair.after, second, whole);
      const measured =
        a && b && (whole ? measureCircle(a, pair.after.scale, dimension.kind) : measureAngle(a, b, dimension.rays));
      if (measured) {
        const ends: DrawingDimensionData["ends"] = [a.ref ?? null, b.ref ?? null];
        return { ...dimension, ...measured, ...keptOffset(dimension, measured), ends, lost: undefined };
      }
      if (pair.same && !(first && second)) return dimension;
      lost += 1;
      return { ...dimension, lost: true };
    }
    const a = follow(pair, dimension.ends?.[0], { x: old.x1, y: old.y1 });
    const b = follow(pair, dimension.ends?.[1], { x: old.x2, y: old.y2 });
    if (typeof a !== "string" && typeof b !== "string") {
      const ends = [a, b].map(({ place, adopted }) => (adopted ? centred(place) : place)) as [PickedPlace, PickedPlace];
      const measured = measureBetween(...ends, pair.after.scale, dimension.kind);
      // Attached only now, it has to mean what it meant when it was drawn.
      const agrees = !(a.adopted || b.adopted) || (measured && Math.abs(measured.value - dimension.value) < 1e-2);
      if (measured && agrees) {
        const refs = ends.map(({ ref }) => ref ?? null) as [DrawingPlaceRef | null, DrawingPlaceRef | null];
        return { ...dimension, ...measured, ends: refs, lost: undefined };
      }
    }
    if (pair.same && a !== "lost" && b !== "lost") return dimension;
    lost += 1;
    return { ...dimension, lost: true };
  });

  const ordinateChains = placed.ordinateChains?.map((chain, index) => {
    const pair = pairs.get(chain.parentViewId ?? "");
    if (!pair) return chain;
    const old = before.ordinateChains![index]!;
    const datum = follow(pair, chain.datumPlace, { x: old.datumX, y: old.datumY });
    const zero = typeof datum === "string" ? { x: chain.datumX, y: chain.datumY } : datum.place;
    return {
      ...chain,
      datumX: zero.x,
      datumY: zero.y,
      datumPlace: typeof datum === "string" ? chain.datumPlace : datum.place.ref,
      points: chain.points.map((point, i) => {
        const found = follow(pair, point.place, { x: old.points[i]!.x, y: old.points[i]!.y });
        if (typeof found === "string" || typeof datum === "string") {
          if (pair.same && found !== "lost" && datum !== "lost") return point;
          lost += 1;
          return { ...point, lost: true };
        }
        const { x, y, ref } = found.place;
        const value = Math.abs(chain.axis === "x" ? x - zero.x : y - zero.y) / pair.after.scale;
        return { ...point, x, y, value, place: ref, lost: undefined };
      }),
    };
  });

  const sheet: DrawingSheetData = {
    ...placed,
    dimensions,
    ordinateChains,
    datums: leaders(placed.datums, before.datums),
    gdtFrames: leaders(placed.gdtFrames, before.gdtFrames),
    surfaceFinishes: leaders(placed.surfaceFinishes, before.surfaceFinishes),
    welds: leaders(placed.welds, before.welds),
    holeCallouts: leaders(placed.holeCallouts, before.holeCallouts, (callout, view) => {
      // The note says what the hole is, so it is read again with it.
      const target = view.holeTargets?.find((hole) => {
        const { x, y } = holeTargetSheetPoint(view, hole);
        return Math.hypot(x - callout.anchorX, y - callout.anchorY) < 0.01;
      });
      return target ? { ...callout, sourceTargetId: target.id, metadata: target.metadata } : null;
    }),
  };
  return { sheet, lost };
}

/** What a view's coordinates are measured from; a detail has those of the view it enlarges. */
function originOf(view: DrawingViewData, views: DrawingViewData[]): [number, number] | null {
  if (view.places) return view.places.origin;
  const source = view.detailOf ? views.find(({ id }) => id === view.detailOf!.sourceViewId) : view;
  return source?.originX === undefined || source.originY === undefined ? null : [source.originX, source.originY];
}
