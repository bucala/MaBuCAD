import { makeBaseBox, type Shape3D } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import { createDocument } from "@/state/documentStore";

import { rebuildAndProjectSection } from "./drawingProjection";
import { initKernel } from "./occ";

describe("a section's cut face", () => {
  beforeAll(() => initKernel(), 30_000);

  it("is hatched whichever axis is cut, off the middle too", async () => {
    // x and y from -20 to 20, z from 0 to 20.
    const shape = makeBaseBox(40, 40, 20) as Shape3D;
    for (const axis of ["x", "y", "z"] as const) {
      for (const keepPositiveSide of [true, false]) {
        const section = await rebuildAndProjectSection(createDocument("part", "P"), {}, axis, 7, keepPositiveSide, {
          shape: shape.clone(),
          parts: [],
        });
        expect(section!.hatchPaths, `${axis} ${keepPositiveSide}`).toHaveLength(1);
      }
    }
  });
});
