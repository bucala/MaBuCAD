import { CatmullRomCurve3, Vector3 } from "three";
import { describe, expect, it } from "vitest";

import { sampleSpans, splineSpans } from "./splineCurve";

describe("splineSpans", () => {
  it.each([
    [[[0, 0], [10, 15], [20, 0]]],
    [[[0, 0], [3, 40], [5, 41], [60, -7], [61, 0]]],
    [[[0, 0], [10, 5]]],
  ])("traces the same curve the viewport draws: %j", (raw) => {
    const points = raw.map(([x, y]) => ({ x: x!, y: y! }));
    const drawn = new CatmullRomCurve3(points.map((p) => new Vector3(p.x, p.y, 0)));
    const samples = sampleSpans(points[0]!, splineSpans(points), 8);

    expect(samples).toHaveLength((points.length - 1) * 8);
    samples.forEach((sample, i) => {
      const expected = drawn.getPoint((i + 1) / samples.length);
      expect(sample.x).toBeCloseTo(expected.x, 6);
      expect(sample.y).toBeCloseTo(expected.y, 6);
    });
  });
});
