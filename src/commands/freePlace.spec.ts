import { describe, expect, it } from "vitest";

import type { DrawingSheetData, DrawingViewData } from "@/types/document";

import { positionDerivedView } from "./drawingViewLayout";
import { labelDrop, placeView, settleViews, viewsMeet, type SheetFrame } from "./freePlace";

const frame: SheetFrame = {
  inside: { left: 14, top: 14, right: 406, bottom: 283 },
  titleBlock: { left: 230, top: 237, right: 410, bottom: 287 },
};
const view = (id: string, patch: Partial<DrawingViewData>): DrawingViewData => ({
  id,
  label: id,
  projection: "front",
  kind: "standard",
  x: 80,
  y: 80,
  scale: 1,
  visiblePaths: [],
  hiddenPaths: [],
  width: 60,
  height: 40,
  originX: 0,
  originY: 0,
  ...patch,
});
const sheet = (...views: DrawingViewData[]): DrawingSheetData => ({
  sourcePart: { fileName: "p.mabucad", path: null },
  mainDirection: "front",
  views,
});
const front = view("front", {});
const section = (patch: Partial<DrawingViewData> = {}, orientation: "vertical" | "horizontal" = "vertical") =>
  view("section", {
    kind: "section",
    ...positionDerivedView(front, { width: 60, height: 40, scale: 1 }, orientation === "vertical" ? "horizontal" : "vertical"),
    section: {
      axis: "x",
      offset: 30,
      keepPositiveSide: true,
      sourceViewId: "front",
      baseProjection: "front",
      orientation,
      localScreenPosition: 30,
      letter: "A",
    },
    ...patch,
  });
const clear = (a: DrawingViewData, b: DrawingViewData) => !viewsMeet(a, b);

describe("placeView", () => {
  it("leaves a new view beside its source when nothing is there", () => {
    const { view: placed, room } = placeView(section(), sheet(front), frame);
    expect(placed).toMatchObject({ x: 170, y: 80 });
    expect(room).toBe("ok");
  });

  it("goes past the view that is there, still level with its source", () => {
    const left = view("left", { projection: "left", x: 170 });
    const { view: placed, room } = placeView(section(), sheet(front, left), frame);
    expect(room).toBe("ok");
    expect(placed.y).toBe(80);
    expect(placed.alignmentUnlocked).toBeUndefined();
    expect(clear(placed, left) && clear(placed, front)).toBe(true);
  });

  it("keeps wide labels under narrow views apart", () => {
    const narrow = view("front", { width: 8, label: "FRONT" });
    const cut = section({ width: 8, label: "SECTION A-A", x: 118 });
    const { view: placed } = placeView(cut, sheet(narrow), frame);
    expect(clear(placed, narrow)).toBe(true);
    expect(placed.y).toBe(80);
  });

  it("stands apart when its row is full, and says so", () => {
    const others = [170, 260, 350].map((x) => view(`v${x}`, { x }));
    const { view: placed, room } = placeView(section(), sheet(front, ...others), frame);
    expect(room).toBe("aside");
    expect(placed.alignmentUnlocked).toBe(true);
    for (const other of [front, ...others]) expect(clear(placed, other)).toBe(true);
  });

  it("keeps off the title block, tables and dimensions", () => {
    const low = view("front", { x: 300, y: 150 });
    const { view: placed } = placeView(section({ x: 300, y: 220 }, "horizontal"), sheet(low), frame);
    expect(placed.x).toBe(300);
    expect(placed.y + 20 + 18).toBeLessThanOrEqual(237);
    const busy: DrawingSheetData = {
      ...sheet(front),
      dimensions: [{ id: "d", kind: "vertical", x1: 110, y1: 60, x2: 110, y2: 100, value: 40, offsetX: 40, offsetY: 0, parentViewId: "front" }],
    };
    expect(placeView(section(), busy, frame).view.x - 30).toBeGreaterThan(153);
  });

  it("owns up to a sheet with no room left", () => {
    const all = view("front", { x: 210, y: 140, width: 380, height: 240 });
    expect(placeView(section(), sheet(all), frame).room).toBe("outside");
  });
});

it("moves a view's label below the dimensions under the view, but not after a far one", () => {
  const under = (offsetY: number) =>
    ({ id: `${offsetY}`, kind: "horizontal", x1: 50, y1: 100, x2: 110, y2: 100, value: 60, offsetX: 0, offsetY, parentViewId: "front" }) as const;
  expect(labelDrop(front, [])).toBe(0);
  expect(labelDrop(front, [under(8)])).toBe(1.5);
  expect(labelDrop(front, [under(16), under(8)])).toBe(9.5);
  expect(labelDrop(front, [under(40)])).toBe(0);
  expect(labelDrop(front, [{ ...under(8), parentViewId: "top" }])).toBe(0);
});

describe("settleViews", () => {
  it("moves a section aside for a standard view added in its place, and nothing else", () => {
    const [cut, detail, over] = [section(), view("detail", { kind: "detail", y: 200 }), view("crop", { kind: "crop", y: 205 })];
    const before = sheet(front, cut, detail, over);
    const views = settleViews(before, { ...before, views: [...before.views, view("left", { projection: "left", x: 170 })] }, frame);
    const now = (id: string) => views.find((candidate) => candidate.id === id)!;
    expect(clear(now("section"), now("left"))).toBe(true);
    expect(now("section").y).toBe(80);
    expect(now("left").x).toBe(170);
    // Put on top of each other by hand, so left alone.
    expect(now("detail")).toBe(detail);
    expect(now("crop")).toBe(over);
  });

  it("spreads standard views that have grown into each other", () => {
    const left = view("left", { projection: "left", x: 170 });
    const before = sheet(front, left);
    const grown = { ...before, views: before.views.map((v) => ({ ...v, width: 100 })) };
    const [f, l] = settleViews(before, grown, frame);
    expect(f!.x).toBe(80);
    expect(l!.x).toBe(210);
  });
});
