import { beforeAll, describe, expect, it } from "vitest";

import { plateText } from "@/assembly/testParts";
import { parseSavedModel } from "@/io/partFiles";
import { viewPointToSheet, type Point } from "@/kernel/drawingGeometry";
import { rebuildAndProjectPart, rebuildAndProjectSection } from "@/kernel/drawingProjection";
import { dimensionText, firstOffset } from "@/kernel/dimensionShape";
import { initKernel } from "@/kernel/occ";
import { centred, measureAngle, measureBetween, measureCircle, pickPlace, type PickedPlace } from "@/kernel/placePicking";
import { viewAxes } from "@/kernel/viewAxes";
import { withDrawingViewPositions } from "@/state/drawingViewMovement";
import type { DrawingDimensionData, DrawingSheetData, DrawingViewData } from "@/types/document";

import { reattachAnnotations } from "./reattachAnnotations";
import { refreshViews, type ViewSource } from "./refreshDrawingViews";

/** A plate standing in the front plane from (0, 0), `width` × 40 × `height` deep, with a
 * bore along Z. `lean` moves its top right corner to the left. */
function plate({ width = 40, height = 12, bore = 5, at = 20, bored = true, blend = 0, lean = 0 } = {}): ViewSource {
  const { document, sketches } = parseSavedModel(plateText(height, { bored }), "Plate");
  const square = sketches.s!;
  square.points = square.points.map((point) => ({ ...point, x: point.x === 40 ? width - (point.y === 40 ? lean : 0) : point.x }));
  const circle = sketches.c!;
  circle.points = circle.points.map((point) => ({ ...point, x: at }));
  circle.entities = circle.entities.map((entity) => ({ ...entity, radius: bore }) as typeof entity);
  if (blend > 0) {
    document.features.push({
      id: "round",
      name: "round",
      kind: "fillet",
      suppressed: false,
      isDefault: false,
      parents: [],
      parameters: { radius: blend },
    });
    document.rollbackIndex = document.features.length;
  }
  return { document, sketches };
}

const view = (id: string, patch: Partial<DrawingViewData>): DrawingViewData => ({
  id,
  label: id,
  projection: "front",
  kind: "standard",
  x: 100,
  y: 100,
  scale: 2,
  visiblePaths: [],
  hiddenPaths: [],
  width: 1,
  height: 1,
  ...patch,
});

/** A sheet with a front, a top and a half section of `source`. */
async function drawn(source: ViewSource): Promise<DrawingSheetData> {
  const { front, top } = (await rebuildAndProjectPart(source.document, source.sketches))!.views;
  const cut = { axis: "x", offset: 20, keepPositiveSide: false } as const;
  const section = (await rebuildAndProjectSection(source.document, source.sketches, viewAxes("front"), cut))!;
  return {
    sourcePart: { fileName: "p.mabucad", path: null },
    mainDirection: "front",
    views: [
      view("front", front),
      view("top", { ...top, projection: "top", y: 220 }),
      view("cut", {
        ...section,
        kind: "section",
        projection: "right",
        x: 220,
        section: { ...cut, sourceViewId: "front", baseProjection: "front", orientation: "vertical", localScreenPosition: 20, letter: "A" },
      }),
    ],
  };
}

const viewOf = (sheet: DrawingSheetData, id: string) => sheet.views.find((candidate) => candidate.id === id)!;

/** Clicks the model point (u, v) of a view, along the view's own axes. */
function click(sheet: DrawingSheetData, id: string, u: number, v: number): PickedPlace {
  const on = viewOf(sheet, id);
  const [originX, originY] = on.places!.origin;
  const place = pickPlace(sheet.views, viewPointToSheet(on, { x: u - originX, y: originY - v }), 3, id);
  expect(place).not.toBeNull();
  return centred(place!);
}

function dimension(sheet: DrawingSheetData, a: PickedPlace, b: PickedPlace): DrawingSheetData {
  const measured = measureBetween(a, b, viewOf(sheet, a.viewId).scale)!;
  const made: DrawingDimensionData = {
    id: `d${sheet.dimensions?.length ?? 0}`,
    ...measured,
    parentViewId: a.viewId,
    ends: [a.ref ?? null, b.ref ?? null],
    offsetX: 0,
    offsetY: -8,
  };
  return { ...sheet, dimensions: [...(sheet.dimensions ?? []), made] };
}

/** Adds an angle between two edges, or the size of a circle. */
function sized(sheet: DrawingSheetData, a: PickedPlace, b?: PickedPlace): DrawingSheetData {
  const measured = b ? measureAngle(a, b)! : measureCircle(a, viewOf(sheet, a.viewId).scale)!;
  const made: DrawingDimensionData = {
    id: `d${sheet.dimensions?.length ?? 0}`,
    ...measured,
    ...firstOffset(measured),
    parentViewId: a.viewId,
    ends: [a.ref ?? null, (b ?? a).ref ?? null],
  };
  return { ...sheet, dimensions: [...(sheet.dimensions ?? []), made] };
}

const texts = (sheet: DrawingSheetData) => sheet.dimensions!.map((d) => dimensionText(d, d.value));

async function updated(sheet: DrawingSheetData, source: ViewSource) {
  const { views } = (await refreshViews(sheet, source))!;
  return reattachAnnotations(sheet, withDrawingViewPositions(sheet, views), false);
}

const values = (sheet: DrawingSheetData) => sheet.dimensions!.map(({ value }) => Math.round(value * 1000) / 1000);

let sheet: DrawingSheetData;
beforeAll(async () => {
  await initKernel();
  sheet = await drawn(plate());
}, 30_000);

describe("picking places on a view", () => {
  it("knows corners, edges, hole centres and the outline of a bore by name", () => {
    expect(click(sheet, "front", 0, 40).ref?.kind).toBe("corner");
    expect(click(sheet, "front", 0, 13).ref).toMatchObject({ kind: "edge" });
    const bore = click(sheet, "front", 25, 20);
    expect(bore.ref).toMatchObject({ kind: "circle", along: undefined });
    expect(bore).toMatchObject(viewPointToSheet(viewOf(sheet, "front"), { x: 20, y: -20 }));
    // From above the bore is two hidden lines, the kernel's circle a chain of short ones.
    expect(click(sheet, "top", 15, -6).ref).toMatchObject({ kind: "outline", side: -1 });
    expect(click(sheet, "top", 25, -6).ref).toMatchObject({ kind: "outline", side: 1 });
    expect(click(sheet, "cut", -6, 25).ref?.kind).toMatch(/outline|trace/);
  });

  it("takes the corner, not the edge beside it, when the click is close to it", () => {
    const corner = viewPointToSheet(viewOf(sheet, "front"), { x: 0, y: -40 });
    const near = pickPlace(sheet.views, { x: corner.x + 1, y: corner.y + 0.3 }, 3)!;
    expect(near).toMatchObject(corner);
    expect(near.line).toBeUndefined();
  });

  it("measures square to an edge, wherever along it the click was", () => {
    const across = dimension(sheet, click(sheet, "front", 0, 11), click(sheet, "front", 40, 31));
    expect(across.dimensions![0]).toMatchObject({ kind: "horizontal" });
    expect(values(across)).toEqual([40]);
    const slanted = measureBetween(click(sheet, "front", 0, 11), click(sheet, "front", 11, 40), 2);
    expect(slanted).toBeNull();
    // A dimension across the bore in a section, or from outside, is its diameter; one
    // between the plate's own sides is not.
    expect(dimension(sheet, click(sheet, "cut", -6, 15), click(sheet, "cut", -6, 25)).dimensions![0]!.diametral).toBe(true);
    expect(across.dimensions![0]!.diametral).toBeUndefined();
  });
});

describe("Update Views with dimensions on the sheet", () => {
  it("measures the changed part anew and moves the dimensions to it", async () => {
    let with_ = dimension(sheet, click(sheet, "front", 0, 40), click(sheet, "front", 40, 40));
    with_ = dimension(with_, click(sheet, "front", 0, 11), click(sheet, "front", 25, 20)); // edge to bore
    with_ = dimension(with_, click(sheet, "top", 15, -6), click(sheet, "top", 25, -6)); // bore diameter
    with_ = dimension(with_, click(sheet, "top", 33, 0), click(sheet, "top", 33, -12)); // thickness
    with_ = dimension(with_, click(sheet, "cut", -6, 15), click(sheet, "cut", -6, 25)); // bore in section
    expect(values(with_)).toEqual([40, 20, 10, 12, 10]);

    const { sheet: next, lost } = await updated(with_, plate({ width: 60, height: 15, bore: 4, at: 20 }));
    expect(lost).toBe(0);
    expect(values(next)).toEqual([60, 20, 8, 15, 8]);
    const front = viewOf(next, "front");
    const [left, right] = [0, 60].map((x): Point => viewPointToSheet(front, { x, y: -40 }));
    const { x1, y1, x2, y2 } = next.dimensions![0]!;
    [x1 - left!.x, y1 - left!.y, x2 - right!.x, y2 - right!.y].forEach((off) => expect(off).toBeCloseTo(0, 3));

    // And back again, to where everything was.
    const { sheet: back } = await updated(next, plate());
    expect(values(back)).toEqual([40, 20, 10, 12, 10]);
    expect(back.dimensions![1]!.x1).toBeCloseTo(with_.dimensions![1]!.x1, 3);
  });

  it("measures angles, radii and diameters anew", async () => {
    const leaning = await drawn(plate({ lean: 40 / Math.sqrt(3), blend: 0 }));
    const right = click(leaning, "front", 40 - 5, 5 * Math.sqrt(3));
    let with_ = sized(leaning, click(leaning, "front", 30, 0), right);
    with_ = sized(with_, click(leaning, "front", 20, 15));
    with_ = dimension(with_, click(leaning, "top", 15, -6), click(leaning, "top", 25, -6));
    expect(texts(with_)).toEqual(["60°", "⌀10.00", "⌀10.00"]);

    const { sheet: next, lost } = await updated(with_, plate({ lean: 40, bore: 4, width: 60 }));
    expect(lost).toBe(0);
    expect(texts(next)).toEqual(["45°", "⌀8.00", "⌀8.00"]);
    const corner = viewPointToSheet(viewOf(next, "front"), { x: 60, y: 0 });
    expect(next.dimensions![0]!.x1).toBeCloseTo(corner.x, 3);
    expect(next.dimensions![0]!.y1).toBeCloseTo(corner.y, 3);
    // The value stays in the middle of its angle, as it was put.
    const { offsetX, offsetY } = next.dimensions![0]!;
    expect((Math.atan2(-offsetY, -offsetX) * 180) / Math.PI).toBeCloseTo(22.5, 3);

    // Square again, the angle is still one; without the bore its diameter is lost.
    const { sheet: gone, lost: two } = await updated(next, plate({ bored: false }));
    expect(two).toBe(2);
    expect(gone.dimensions!.map((d) => !!d.lost)).toEqual([false, true, true]);
    expect(texts(gone)[0]).toBe("90°");
    expect(texts((await updated(gone, plate({ bore: 6 }))).sheet)).toEqual(["90°", "⌀12.00", "⌀12.00"]);
  });

  it("follows the radius of a fillet", async () => {
    const round = await drawn(plate({ blend: 3 }));
    const at = 3 - 3 * Math.SQRT1_2;
    const with_ = sized(round, click(round, "front", at, at));
    expect(texts(with_)).toEqual(["R3.00"]);
    const { sheet: next, lost } = await updated(with_, plate({ blend: 5 }));
    expect(lost).toBe(0);
    expect(texts(next)).toEqual(["R5.00"]);
  });

  it("follows edges whose corners were rounded, and marks what is gone until it is back", async () => {
    let with_ = dimension(sheet, click(sheet, "front", 0, 11), click(sheet, "front", 40, 31));
    with_ = dimension(with_, click(sheet, "front", 0, 11), click(sheet, "front", 25, 20));
    const { sheet: next, lost } = await updated(with_, plate({ width: 50, bored: false }));
    expect(lost).toBe(1);
    expect(next.dimensions!.map((d) => !!d.lost)).toEqual([false, true]);
    expect(values(next)).toEqual([50, 20]);

    const { sheet: back, lost: none } = await updated(next, plate({ width: 50, at: 30 }));
    expect(none).toBe(0);
    expect(back.dimensions!.map((d) => !!d.lost)).toEqual([false, false]);
    expect(values(back)).toEqual([50, 30]);
  });

  it("attaches dimensions from older drawings where they still fit and marks the others", async () => {
    let old = dimension(sheet, click(sheet, "front", 0, 40), click(sheet, "front", 40, 40));
    old = dimension(old, click(sheet, "front", 0, 0), click(sheet, "front", 25, 20));
    old = {
      ...old,
      dimensions: old.dimensions!.map((d) => ({ ...d, ends: undefined })),
      views: old.views.map((v) => ({ ...v, places: undefined })),
    };
    const unchanged = await updated(old, plate());
    expect(unchanged.lost).toBe(0);
    expect(unchanged.sheet.dimensions!.every((d) => d.ends?.every(Boolean))).toBe(true);
    expect(values((await updated(unchanged.sheet, plate({ width: 50 }))).sheet)[0]).toBe(50);

    const changed = await updated(old, plate({ width: 50 }));
    expect(changed.sheet.dimensions!.map((d) => !!d.lost)).toEqual([true, false]);
  });

  it("carries symbols and ordinates along, and leaves free ones where they are", async () => {
    const [top, bore, zero] = [click(sheet, "front", 40, 20), click(sheet, "front", 25, 20), click(sheet, "front", 0, 0)];
    const symbol = { letter: "A", parentViewId: "front" };
    const { sheet: next } = await updated(
      {
        ...sheet,
        datums: [
          { ...symbol, id: "a", anchorX: top.x, anchorY: top.y, labelX: top.x + 10, labelY: top.y, place: top.ref },
          { ...symbol, id: "b", anchorX: 20, anchorY: 20, labelX: 30, labelY: 20 },
        ],
        ordinateChains: [{
          id: "o",
          parentViewId: "front",
          axis: "x",
          datumX: zero.x,
          datumY: zero.y,
          datumPlace: zero.ref,
          points: [{ id: "p", x: bore.x, y: bore.y, value: 20, place: bore.ref }],
        }],
      },
      plate({ width: 60, at: 35 }),
    );
    // The view keeps its middle, so 20 mm more at scale 2 is 20 mm to the right.
    expect(next.datums![0]!.anchorX).toBeCloseTo(top.x + 20, 3);
    expect(next.datums![0]!.labelX).toBeCloseTo(top.x + 30, 3);
    expect(next.datums![1]).toMatchObject({ anchorX: 20, labelX: 30 });
    expect(next.datums![1]!.lost).toBeUndefined();
    expect(next.ordinateChains![0]!.points[0]!.value).toBeCloseTo(35, 3);
  });

  it("keeps a corner's dimension honest when a fillet takes the corner away", async () => {
    let with_ = dimension(sheet, click(sheet, "front", 0, 40), click(sheet, "front", 40, 40));
    with_ = dimension(with_, click(sheet, "front", 0, 11), click(sheet, "front", 40, 31));
    const { sheet: next } = await updated(with_, plate({ width: 50, blend: 3 }));
    // Corners are gone and say so. The outline's edges have gone too: it is all round now.
    expect(next.dimensions![0]!.lost).toBe(true);
    for (const { lost, value } of next.dimensions!) expect(lost || Math.abs(value - 50) < 1e-3).toBe(true);
  });
});
