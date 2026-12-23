import { beforeAll, describe, expect, it } from "vitest";

import type { MeshOf } from "@/assembly/mates";
import { loadText, plateText } from "@/assembly/testParts";
import { assembleModel } from "@/commands/assemblySource";
import { createDocument } from "@/state/documentStore";
import type { AssemblyData, DrawingViewData } from "@/types/document";

import { assembleShape, type AssembledModel } from "./assemblyShape";
import { sheetPointToView, viewPointToSheet } from "./drawingGeometry";
import { rebuildAndProjectAuxiliary, rebuildAndProjectPart, rebuildAndProjectSection } from "./drawingProjection";
import type { ProjectedGeometry } from "./drawingProjection";
import { clearestSpot, itemAt } from "./itemMap";
import { initKernel } from "./occ";
import { viewAxes } from "./viewAxes";

/** A 40 × 40 plate, z 0–10, with a 25 thick block standing on it, z 10–35, shifted 15 in x.
 * Both have a bore through the middle, which the samples below stay clear of. */
let model: AssembledModel;
const document = createDocument("assembly", "A");

const viewOf = (geometry: ProjectedGeometry, patch: Partial<DrawingViewData> = {}): DrawingViewData => ({
  id: "view",
  label: "",
  projection: "front",
  x: 200,
  y: 100,
  scale: 2,
  ...geometry,
  ...patch,
});

/** Who is seen at a fraction of the view's width and height, from its top left. */
const seenAt = (view: DrawingViewData, fx: number, fy: number) =>
  itemAt(
    [view],
    { x: view.x + (fx - 0.5) * view.width * view.scale, y: view.y + (fy - 0.5) * view.height * view.scale },
    0,
  )?.componentId;

/** What is left of a cut to the right of `x`, seen from the cut. */
const sectionAt = async (x: number, of: AssembledModel) => {
  const cut = { axis: "x", offset: x, keepPositiveSide: true } as const;
  return viewOf((await rebuildAndProjectSection(document, {}, viewAxes("front"), cut, of))!);
};

beforeAll(async () => {
  await initKernel();
  const meshes = { plate: await loadText(plateText(10)), block: await loadText(plateText(25)) };
  const component = (id: "plate" | "block", x: number, z: number) => ({
    id,
    name: id,
    source: { fileName: `${id}.mabucad`, path: null },
    transform: { position: [x, 0, z], quaternion: [0, 0, 0, 1] },
    grounded: true,
    suppressed: false,
  });
  const assembly = { components: [component("plate", 0, 0), component("block", 15, 10)] } as unknown as AssemblyData;
  model = assembleModel(assembly, ((id: "plate" | "block") => meshes[id]) as MeshOf);
}, 30_000);

describe("item map", () => {
  it("knows the nearest component in every direction", async () => {
    const { views } = (await rebuildAndProjectPart(document, {}, model))!;
    // From the front the block covers most of the plate; only 15 mm of 55 stick out.
    const front = viewOf(views.front);
    expect(front.width).toBeCloseTo(55, 3);
    const across = (view: DrawingViewData) => [0.1, 0.4, 0.9].map((f) => seenAt(view, f, 0.2));
    expect(across(front)).toEqual(["plate", "block", "block"]);
    // From behind it is the plate that covers the block, now sticking out on the left.
    const back = viewOf(views.back);
    expect(across(back)).toEqual(["block", "plate", "plate"]);
    // Seen from the side, one lies above the other, 10 mm and 25 mm of 35.
    for (const [kind, geometry] of [["top", views.top], ["right", views.right]] as const) {
      const side = viewOf(geometry);
      const upright = Math.abs(side.height - 35) < 0.01;
      const seen = [0.1, 0.9].map((f) => (upright ? seenAt(side, 0.6, f) : seenAt(side, f, 0.6)));
      expect(new Set(seen), kind).toEqual(new Set(["plate", "block"]));
    }
    expect(views.iso.itemMap!.runs.length).toBeLessThan(20_000);
    // Views of a single part have nothing to number.
    expect(clearestSpot({ ...front, itemMap: undefined }, ["plate"])).toBeNull();
  });

  it("agrees with the outlines of a tilted view", async () => {
    const view = viewOf((await rebuildAndProjectAuxiliary(document, {}, viewAxes("front"), "horizontal", 30, model))!);
    for (const id of ["plate", "block"]) {
      const spot = clearestSpot(view, [id])!;
      expect(itemAt([view], spot, 0)?.componentId).toBe(id);
    }
  });

  it("sees what a section leaves, also where two parts touch", async () => {
    // Cut across both, 20 mm in: each still in its place, seen from the cut.
    const both = await sectionAt(20, model);
    for (const id of ["plate", "block"]) expect(clearestSpot(both, [id])?.componentId).toBe(id);
    // Past the end of the plate only the block is left.
    const block = await sectionAt(45, model);
    expect(clearestSpot(block, ["plate"])).toBeNull();
    expect(clearestSpot(block, ["block"])).not.toBeNull();

    // A second plate touches the first at x = 40. Looking into the cut first one, that wall is
    // the first thing met, and it is still the first plate's.
    const [plate] = model.parts;
    const beside = { ...plate!, componentId: "beside", transform: { ...plate!.transform, position: [40, 0, 0] as [number, number, number] } };
    const pair = { shape: assembleShape([plate!, beside]), parts: [plate!, beside] };
    const wall = await sectionAt(5, pair);
    expect([0.2, 0.5, 0.8].map((f) => seenAt(wall, f, 0.5))).toEqual(["plate", "plate", "plate"]);
  });

  it("picks the middle of a part, and forgives a near miss", async () => {
    const { views } = (await rebuildAndProjectPart(document, {}, model))!;
    const front = viewOf(views.front);
    // The strip of plate left uncovered is 15 mm wide, at 2:1.
    const spot = clearestSpot(front, ["plate"])!;
    expect(spot.x).toBeCloseTo(front.x - front.width + 15, 0);
    // The block's bore is no place to point at.
    const block = clearestSpot(front, ["block"])!;
    expect(Math.hypot(block.x - (front.x + 15), block.y - front.y)).toBeGreaterThan(10);
    const right = front.x + front.width;
    expect(itemAt([front], { x: right + 2, y: front.y }, 3)).toMatchObject({ componentId: "block", viewId: "view" });
    expect(itemAt([front], { x: right + 4, y: front.y }, 3)).toBeNull();
  });

  it("stays inside what a derived view shows", async () => {
    const { views } = (await rebuildAndProjectPart(document, {}, model))!;
    const cropOf = { sourceViewId: "view", x: 0, y: 0, width: 12, height: 40, sourceHeight: views.front.height, letter: "A" };
    const crop = viewOf(views.front, { kind: "crop", width: 12, height: 40, cropOf });
    expect(clearestSpot(crop, ["block"])).toBeNull();
    expect(clearestSpot(crop, ["plate"])!.x).toBeLessThan(crop.x + 12);
    expect(seenAt(crop, 0.5, 0.5)).toBe("plate");

    const detailOf = { sourceViewId: "view", cx: 47, cy: 8, radius: 5, sourceHeight: views.front.height };
    const detail = viewOf(views.front, { kind: "detail", width: 10, height: 10, scale: 4, detailOf });
    expect(seenAt(detail, 0.5, 0.5)).toBe("block");
    const point = { x: 3, y: -7 };
    const back = sheetPointToView(detail, viewPointToSheet(detail, point));
    expect([back.x, back.y]).toEqual([expect.closeTo(3, 9), expect.closeTo(-7, 9)]);
  });
});
