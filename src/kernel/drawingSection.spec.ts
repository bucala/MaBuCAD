import { makeBaseBox, type Shape3D } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import { createDocument } from "@/state/documentStore";

import { rebuildAndProjectSection } from "./drawingProjection";
import { initKernel } from "./occ";
import { viewAxes } from "./viewAxes";

describe("a section's cut face", () => {
  beforeAll(() => initKernel(), 30_000);

  it("is hatched whichever axis is cut, off the middle too", async () => {
    // x and y from -20 to 20, z from 0 to 20.
    const shape = makeBaseBox(40, 40, 20) as Shape3D;
    for (const axis of ["x", "y", "z"] as const) {
      for (const keepPositiveSide of [true, false]) {
        const section = await rebuildAndProjectSection(createDocument("part", "P"), {}, viewAxes(axis === "z" ? "top" : "front"), {
          axis,
          offset: 7,
          keepPositiveSide,
        }, { shape: shape.clone(), parts: [] });
        expect(section!.hatchPaths, `${axis} ${keepPositiveSide}`).toHaveLength(1);
        // Over the cut face itself: the whole of the view, here.
        const numbers = section!.hatchPaths[0]!.match(/-?\d+(\.\d+)?(e-?\d+)?/g)!.map(Number);
        const [x, y] = [0, 1].map((from) => numbers.filter((_, i) => i % 2 === from));
        const ends = [Math.min(...x!), Math.max(...x!), Math.min(...y!), Math.max(...y!)];
        [0, section!.width, -section!.height, 0].forEach((end, i) => expect(Math.abs(ends[i]! - end)).toBeLessThan(2));
      }
    }
  });
});
