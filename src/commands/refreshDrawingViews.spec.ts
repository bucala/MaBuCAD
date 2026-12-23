import { makeBaseBox, type Shape3D } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import { rebuildAndProjectAlong, rebuildAndProjectPart } from "@/kernel/drawingProjection";
import { initKernel } from "@/kernel/occ";
import { cutThroughLine, viewAxes } from "@/kernel/viewAxes";
import { createDocument } from "@/state/documentStore";
import type { DrawingSheetData, DrawingViewData, StandardProjectionKind } from "@/types/document";

import { moveAlignedViews } from "./drawingViewLayout";
import { refreshViews, type ViewSource } from "./refreshDrawingViews";

/** 40 wide, 30 high, 20 deep, with a corner missing so that no two sides look the same. */
let shape: Shape3D;
const source = (of = shape): ViewSource => ({
  document: createDocument("part", "P"),
  sketches: {},
  assembled: { shape: of.clone(), parts: [] },
});

const view = (id: string, patch: Partial<DrawingViewData>): DrawingViewData => ({
  id,
  label: id,
  projection: "front",
  kind: "standard",
  x: 100,
  y: 100,
  scale: 1,
  visiblePaths: [],
  hiddenPaths: [],
  width: 40,
  height: 30,
  originX: 0,
  originY: 0,
  ...patch,
});
const sheet = (views: DrawingViewData[], main?: StandardProjectionKind): DrawingSheetData => ({
  sourcePart: { fileName: "p.mabucad", path: null },
  views,
  mainDirection: main,
});
const size = ({ width, height }: DrawingViewData) => [Math.round(width), Math.round(height)];

beforeAll(async () => {
  await initKernel();
  const box = (x: number, y: number, z: number, at: [number, number, number]) =>
    makeBaseBox(x, y, z).translate([at[0] + x / 2, at[1] + y / 2, at[2]]) as Shape3D;
  shape = box(40, 30, 20, [0, 0, 0]).cut(box(10, 8, 6, [30, 22, 14])) as Shape3D;
}, 30_000);

describe("Update Views on a drawing from an older version", () => {
  /** As they were drawn then: top from below, right lying on its side. */
  const oldViews = async () => {
    const [front, top, right] = (await rebuildAndProjectAlong(
      createDocument("part", "P"),
      {},
      [
        { xAxis: [1, 0, 0], direction: [0, 0, 1] },
        { xAxis: [1, 0, 0], direction: [0, -1, 0] },
        { xAxis: [0, 1, 0], direction: [1, 0, 0] },
      ],
      source().assembled,
    ))!;
    return { front: front!, top: top!, right: right! };
  };

  it("turns the views the right way, side by side without overlap", async () => {
    const old = await oldViews();
    const next = (await refreshViews(
      sheet([
        view("f", { ...old.front }),
        view("t", { ...old.top, projection: "top", y: 160 }),
        view("r", { ...old.right, projection: "right", x: 40 }),
      ]),
      source(),
    ))!;
    const now = (await rebuildAndProjectPart(createDocument("part", "P"), {}, source().assembled))!.views;
    expect(next.mainDirection).toBe("front");
    const [f, t, r] = next.views;
    expect(f!.visiblePaths).toEqual(old.front.visiblePaths);
    expect(t!.visiblePaths).toEqual(now.top.visiblePaths);
    expect(t!.visiblePaths).not.toEqual(old.top.visiblePaths);
    expect([size(old.right as DrawingViewData), size(r!)]).toEqual([[30, 20], [20, 30]]);
    expect(r!.y).toBe(f!.y);
    expect(r!.x + r!.width / 2).toBeLessThan(f!.x - f!.width / 2);
  });

  it("recognises which side the main view shows", async () => {
    const old = await oldViews();
    const next = (await refreshViews(sheet([view("f", { ...old.top })]), source()))!;
    expect(next.mainDirection).toBe("top");
    expect(size(next.views[0]!)).toEqual([40, 20]);
    // The model has changed since: nothing to tell by, so the front it is.
    const changed = (await refreshViews(sheet([view("f", { ...old.top, visiblePaths: ["M 0 0 L 1 1"] })]), source()))!;
    expect(changed.mainDirection).toBe("front");
  });

  it("moves a section's line to where the cut now shows", async () => {
    const old = await oldViews();
    // A vertical line on the old Right view cut across the height, 10 up.
    const section = view("s", {
      kind: "section",
      section: { axis: "y", offset: 10, keepPositiveSide: true, sourceViewId: "r", orientation: "vertical", localScreenPosition: 10, letter: "A" },
    });
    const views = [view("f", { ...old.front }), view("r", { ...old.right, projection: "right" }), section];
    const next = (await refreshViews(sheet(views), source()))!.views;
    const [, r, s] = next;
    expect(s!.section).toMatchObject({ orientation: "horizontal", axis: "y", offset: 10 });
    expect(s!.section!.localScreenPosition).toBeCloseTo(20, 4);
    expect(size(s!)).toEqual([20, 40]);
    expect(s!.x).toBe(r!.x);
    expect(s!.y - s!.height / 2).toBeGreaterThan(r!.y + r!.height / 2);
  });
});

describe("Update Views", () => {
  it("keeps a shorter section level with its source", async () => {
    // The cut takes a post off the top with it.
    const made = (await refreshViews(sheet([view("f", {})], "front"), source()))!.views[0]!;
    const cut = { axis: "x", offset: 20, keepPositiveSide: true, sourceViewId: "f", letter: "A" } as const;
    const tall = shape.clone().fuse(makeBaseBox(5, 10, 5).translate([5, 35, 5]) as Shape3D) as Shape3D;
    const section = view("s", { kind: "section", x: 200, section: { ...cut, orientation: "vertical", localScreenPosition: 0 } });
    const [f, s] = (await refreshViews(sheet([made, section], "front"), source(tall)))!.views;
    expect([Math.round(f!.height), Math.round(s!.height)]).toEqual([40, 30]);
    expect(s!.y + s!.height / 2).toBeCloseTo(f!.y + f!.height / 2, 3);
    // And stays so when the source moves.
    const moved = moveAlignedViews([f!, s!], "f", 100, 130);
    expect(moved[1]!.y - s!.y).toBeCloseTo(30, 6);
  });

  it("keeps the main direction and redraws everything made from a view", async () => {
    const before = (await refreshViews(sheet([view("f", {}), view("r", { projection: "right" })], "top"), source()))!;
    expect(before.mainDirection).toBe("top");
    const [f, r] = before.views;
    const cut = cutThroughLine(viewAxes("front", "top"), { orientation: "vertical", at: 25, keepIncreasing: false });
    const from = { sourceViewId: "f", letter: "A" };
    const views = [
      f!,
      r!,
      view("s", { kind: "section", section: { ...cut, ...from, orientation: "vertical", localScreenPosition: 25 } }),
      view("a", { kind: "auxiliary", auxiliaryOf: { ...from, baseProjection: "front", tiltAxis: "horizontal", angle: 30 } }),
      view("d", { kind: "detail", width: 10, height: 10, detailOf: { ...from, cx: 35, cy: 3, radius: 5, sourceHeight: 20 } }),
      view("c", { kind: "crop", width: 10, height: 10, cropOf: { ...from, x: 28, y: 8, width: 10, height: 10, sourceHeight: 20 } }),
      view("b", { kind: "broken", brokenOf: { ...from, orientation: "vertical", start: 10, end: 20 } }),
    ];
    // Now 5 longer on the left and 5 deeper at the back, which is up on this sheet.
    const grown = shape.clone().fuse(makeBaseBox(45, 30, 25).translate([17.5, 15, -5]).cut(
      makeBaseBox(40, 30, 20).translate([20, 15, 0]) as Shape3D,
    ) as Shape3D) as Shape3D;
    const next = (await refreshViews(sheet(views, "top"), source(grown)))!.views;
    const by = (id: string) => next.find((candidate) => candidate.id === id)!;
    expect(size(by("f"))).toEqual([45, 25]);
    // The line stays on the model, 30 from the new left edge; the section is as high as its source.
    expect(by("s").section!.localScreenPosition).toBeCloseTo(30, 4);
    expect(Math.round(by("s").height)).toBe(25);
    expect(by("s").hatchPaths).toHaveLength(1);
    expect(by("a").visiblePaths.length).toBeGreaterThan(4);
    expect(by("d").visiblePaths).toEqual(by("f").visiblePaths);
    expect([by("d").detailOf!.cx, by("d").detailOf!.cy, by("d").detailOf!.sourceHeight].map(Math.round)).toEqual([40, 8, 25]);
    expect([by("c").cropOf!.x, by("c").cropOf!.y].map(Math.round)).toEqual([33, 13]);
    expect([by("b").brokenOf!.start, by("b").brokenOf!.end].map(Math.round)).toEqual([15, 25]);
    for (const { id, x, y } of views) expect([by(id).x, Math.round(by(id).y)], id).toEqual([x, y]);
  });
});
