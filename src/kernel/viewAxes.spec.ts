import { makeBaseBox, type Shape3D } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import { createDocument } from "@/state/documentStore";
import type { StandardProjectionKind } from "@/types/document";

import {
  rebuildAndProjectPart,
  rebuildAndProjectSection,
  type ProjectedGeometry,
  type ProjectedViews,
} from "./drawingProjection";
import { initKernel } from "./occ";
import { cutThroughLine, directionName, lineOfCut, sectionAxes, viewAxes } from "./viewAxes";

const document = createDocument("part", "P");

/** A box from the origin to 40 wide (x), 30 high (y) and 20 deep (z), its front at z = 20, with
 * a 6 × 6 pocket sunk 10 deep into the top, 2 from the left side and 2 from the front. */
let shape: Shape3D;
const model = () => ({ shape: shape.clone(), parts: [] });
const project = async (main?: StandardProjectionKind): Promise<ProjectedViews> =>
  (await rebuildAndProjectPart(document, {}, model(), main))!.views;

beforeAll(async () => {
  await initKernel();
  const box = (x: number, y: number, z: number, at: [number, number, number]) =>
    makeBaseBox(x, y, z).translate([at[0] + x / 2, at[1] + y / 2, at[2]]) as Shape3D;
  shape = box(40, 30, 20, [0, 0, 0]).cut(box(6, 10, 6, [2, 20, 12])) as Shape3D;
}, 30_000);

/** The straight lines of a view from its lower left corner, as "x1,y1 x2,y2" with ends in order. */
const linesOf = (paths: string[]) =>
  new Set(
    paths.flatMap((path) => {
      const numbers = path.match(/-?\d+(\.\d+)?(e-?\d+)?/g)!.map(Number);
      const points = numbers.flatMap((x, i) => (i % 2 ? [] : [[Math.round(x) + 0, Math.round(-numbers[i + 1]!) + 0]]));
      if (/z\s*$/i.test(path)) points.push(points[0]!);
      return points.slice(1).map((end, i) =>
        [points[i]!, end]
          .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)
          .map((point) => point.join(","))
          .join(" "),
      );
    }),
  );
const size = ({ width, height }: ProjectedGeometry) => [Math.round(width), Math.round(height)];

describe("the directions of drawing views", () => {
  it("shows each side upright and from outside", async () => {
    const { front, back, top, bottom, right, left } = await project();
    for (const view of [front, back]) expect(size(view)).toEqual([40, 30]);
    for (const view of [top, bottom]) expect(size(view)).toEqual([40, 20]);
    for (const view of [right, left]) expect(size(view)).toEqual([20, 30]);

    // The pocket's floor is seen from above only: at the left, by the lower edge, which is
    // the front's. From below it is hidden and by the upper edge.
    expect(linesOf(top.visiblePaths)).toContain("2,2 8,2");
    expect(linesOf(bottom.visiblePaths)).not.toContain("2,18 8,18");
    expect(linesOf(bottom.hiddenPaths)).toContain("2,18 8,18");
    // Everywhere else it hangs from the top edge: on the left from the front, on the right
    // from behind; from the right it is by the front, which is on the left there.
    expect(linesOf(front.hiddenPaths)).toContain("2,20 8,20");
    expect(linesOf(back.hiddenPaths)).toContain("32,20 38,20");
    expect(linesOf(right.hiddenPaths)).toContain("2,20 8,20");
    expect(linesOf(left.hiddenPaths)).toContain("12,20 18,20");
  });

  it("looks down on the model in the isometric view", async () => {
    const { iso } = await project();
    expect(viewAxes("iso").direction.every((part) => part > 0)).toBe(true);
    // Nine edges of the box, the pocket's mouth and what shows of its inside; from below
    // there would be only the nine.
    expect(linesOf(iso.visiblePaths).size).toBeGreaterThan(9 + 4);
  });

  it("unfolds the other views from the main one", async () => {
    // With Top in the middle, the front lies below it and the right side leans on its right.
    const views = await project("top");
    expect(size(views.front)).toEqual([40, 20]);
    expect(linesOf(views.front.visiblePaths)).toContain("2,2 8,2");
    expect(size(views.bottom)).toEqual([40, 30]);
    expect(directionName(viewAxes("bottom", "top"))).toBe("front");
    expect(linesOf(views.bottom.hiddenPaths)).toContain("2,20 8,20");
    expect(directionName(viewAxes("right", "top"))).toBe("right");
    expect(size(views.right)).toEqual([30, 20]);
    expect(directionName(viewAxes("back", "top"))).toBe("bottom");
  });

  it("has right-handed axes everywhere", () => {
    const names = ["front", "top", "bottom", "left", "right", "back", "iso"] as const;
    for (const main of names) {
      for (const slot of names) {
        const { xAxis: x, yAxis: y, direction: d } = viewAxes(slot, main);
        const cross = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
        cross.forEach((part, i) => expect(part, `${slot} of ${main}`).toBeCloseTo(d[i]!, 9));
      }
    }
  });
});

describe("sections", () => {
  const slots = ["front", "top", "bottom", "left", "right", "back"] as const;

  it("cuts where the line is drawn, on any view and either way", () => {
    for (const slot of slots) {
      const axes = viewAxes(slot);
      for (const orientation of ["vertical", "horizontal"] as const) {
        for (const keepIncreasing of [true, false]) {
          const line = { orientation, at: 7, keepIncreasing };
          const cut = cutThroughLine(axes, line);
          expect(lineOfCut(axes, cut), slot).toEqual(line);
          // Seen from the half that is gone, towards the one that stays.
          const { direction, xAxis, yAxis } = sectionAxes(axes, cut);
          const along = orientation === "vertical" ? axes.xAxis : axes.yAxis;
          expect(direction.map((part) => part + 0)).toEqual(along.map((part) => (keepIncreasing ? -part : part) + 0));
          // Level with its source across the line.
          if (orientation === "vertical") expect(yAxis).toEqual(axes.yAxis);
          else expect(xAxis).toEqual(axes.xAxis);
        }
      }
    }
    expect(lineOfCut(viewAxes("top"), { axis: "y", offset: 0, keepPositiveSide: true })).toBeNull();
  });

  it("shows the cut face in front, whichever axis it is across", async () => {
    // Through the pocket: its profile breaks the outline of the cut face, and is visible.
    const across = async (slot: (typeof slots)[number], orientation: "vertical" | "horizontal", at: number) => {
      const axes = viewAxes(slot);
      const cut = cutThroughLine(axes, { orientation, at, keepIncreasing: true });
      return (await rebuildAndProjectSection(document, {}, axes, cut, model()))!;
    };
    // From the front, looking right: the section stands as high as the front view does.
    const x = await across("front", "vertical", 5);
    expect(size(x)).toEqual([20, 30]);
    expect(linesOf(x.visiblePaths)).toContain("12,20 18,20");
    // On Top, up the sheet is towards the back: looking there, the front is cut off.
    const z = await across("top", "horizontal", -15);
    expect(size(z)).toEqual([40, 30]);
    // Seen from the front, its x running as on Top, the pocket's floor is 10 below the top.
    expect(linesOf(z.visiblePaths)).toContain("2,20 8,20");
    expect(z.hatchPaths).toHaveLength(1);
  });
});
