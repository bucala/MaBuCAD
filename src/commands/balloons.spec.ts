import { describe, expect, it } from "vitest";

import type { DrawingViewData } from "@/types/document";

import { autoBalloons, BALLOON_RADIUS } from "./balloons";

/** Parts in rows of one cell each: `count` of them down a 100 × 100 view. */
const stacked = (count: number, x: number, y: number): DrawingViewData => ({
  id: "v",
  label: "",
  projection: "front",
  x,
  y,
  scale: 1,
  visiblePaths: [],
  hiddenPaths: [],
  width: 100,
  height: 100,
  itemMap: {
    ids: Array.from({ length: count }, (_, i) => `c${i}`),
    cell: 100 / count,
    columns: count,
    runs: Array.from({ length: count }, (_, i) => `${i + 1}x${count}`).join(" "),
  },
});
const itemsOf = (count: number) => Array.from({ length: count }, (_, i) => ({ partName: `P${i}`, componentIds: [`c${i}`] }));

describe("auto balloons", () => {
  it("spreads crowded numbers out without crossing leaders, and stays on the sheet", () => {
    const { balloons, hidden } = autoBalloons(stacked(20, 200, 220), itemsOf(20), [], { width: 420, height: 297 });
    expect(hidden).toBe(0);
    expect(balloons).toHaveLength(20);
    for (const side of [-1, 1]) {
      const column = balloons.filter(({ labelX }) => Math.sign(labelX - 200) === side);
      for (let i = 1; i < column.length; i += 1) {
        expect(column[i]!.anchorY).toBeGreaterThan(column[i - 1]!.anchorY);
        expect(column[i]!.labelY - column[i - 1]!.labelY).toBeGreaterThanOrEqual(BALLOON_RADIUS * 2);
      }
    }
    expect(Math.max(...balloons.map(({ labelY }) => labelY))).toBeLessThanOrEqual(297 - BALLOON_RADIUS);
  });

  it("counts the parts it could not reach", () => {
    const items = [...itemsOf(2), { partName: "Inside", componentIds: ["hidden"] }];
    const { balloons, hidden } = autoBalloons(stacked(2, 10, 100), items, [], { width: 420, height: 297 });
    expect([balloons.length, hidden]).toEqual([2, 1]);
    expect(Math.min(...balloons.map(({ labelX }) => labelX))).toBeGreaterThan(BALLOON_RADIUS);
  });
});
