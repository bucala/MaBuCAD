import { describe, expect, it } from "vitest";

import type { DrawingDimensionData } from "@/types/document";

import { dimensionShape, dimensionText, firstOffset, keptOffset, movedTo } from "./dimensionShape";
import type { Point } from "./drawingGeometry";
import { measureAngle, measureCircle, sameCircle, type PickedPlace } from "./placePicking";

const edge = (a: Point, b: Point, at: Point = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }): PickedPlace => ({ viewId: "v", line: [a, b], ...at });
const made = (measured: Partial<DrawingDimensionData>, offset?: [number, number]): DrawingDimensionData => {
  const base = { id: "d", ...measured } as DrawingDimensionData;
  return { ...base, ...(offset ? { offsetX: offset[0], offsetY: offset[1] } : firstOffset(base)) };
};
const circle = (r: number, arc?: [number, number, number]): PickedPlace => ({ viewId: "v", x: 0, y: 0, circle: { x: 0, y: 0, r, arc } });

describe("an angle", () => {
  const level = edge({ x: 0, y: 0 }, { x: 60, y: 0 });
  const rising = edge({ x: 0, y: 0 }, { x: 30, y: -30 });

  it("is measured between the sides that were clicked", () => {
    expect(measureAngle(level, rising)!.value).toBeCloseTo(45);
    const crossing = (x: number) => edge({ x: -30, y: 30 }, { x: 30, y: -30 }, { x, y: -x });
    expect(measureAngle(level, crossing(10))!.value).toBeCloseTo(45);
    expect(measureAngle(level, crossing(-10))!.value).toBeCloseTo(135);
    expect(measureAngle(level, edge({ x: 0, y: 5 }, { x: 60, y: 5 }))).toBeNull();
  });

  it("meets where the edges would, drawn out to its line", () => {
    const measured = measureAngle(edge({ x: 20, y: 0 }, { x: 40, y: 0 }), edge({ x: 0, y: -20 }, { x: 0, y: -30 }))!;
    expect(measured).toMatchObject({ x1: 0, y1: 0, value: 90 });
    const { extensions, label } = dimensionShape(made(measured, [40, -40]));
    expect(extensions).toHaveLength(2);
    expect(extensions[0]![0].x).toBeCloseTo(40);
    expect(extensions[0]![1].x).toBeCloseTo(Math.hypot(40, 40));
    expect(label.x).toBeCloseTo(40);
    expect(label.y).toBeCloseTo(-40);
  });

  it("becomes the one its value is dragged into", () => {
    const angle = made(measureAngle(level, rising)!);
    const other = { ...angle, ...movedTo(angle, -5, -20) };
    expect(other.value).toBeCloseTo(135);
    expect(movedTo(other, 20, -8).value).toBeCloseTo(45);
    expect(movedTo(other, -20, 8).value).toBeCloseTo(45);
    expect(movedTo({ ...angle, lost: true }, -5, -20).value).toBeUndefined();
  });

  it("keeps its side and its place in it when the edges turn", () => {
    const angle = made(measureAngle(level, rising)!, [20 * Math.cos(Math.PI / 6), -20 * Math.sin(Math.PI / 6)]);
    const wider = measureAngle(level, edge({ x: -10, y: -40 }, { x: 0, y: 0 }), angle.rays)!;
    expect(wider.value).toBeCloseTo(90 + (Math.atan(1 / 4) * 180) / Math.PI);
    const { offsetX, offsetY } = keptOffset(angle, wider);
    expect(Math.hypot(offsetX, offsetY)).toBeCloseTo(20);
    expect((Math.atan2(-offsetY, offsetX) * 180) / Math.PI).toBeCloseTo((wider.value * 2) / 3);
  });
});

describe("a circle", () => {
  it("is a diameter whole, a radius up to half", () => {
    expect(measureCircle(circle(10), 2)).toMatchObject({ kind: "diameter", value: 10 });
    expect(measureCircle(circle(10, [0, 0.5, 1]), 2)).toMatchObject({ kind: "radius", value: 5 });
    expect(measureCircle(circle(10, [0, 2, 4]), 2)).toMatchObject({ kind: "diameter", value: 10 });
    expect(measureCircle(circle(10), 2, "radius")!.value).toBe(5);
  });

  it("is told from another with the same centre", () => {
    const rim = (r: number): PickedPlace => ({ ...circle(r), ref: { kind: "circle", faces: [["f"]], near: [], point: [0, 0], along: 1 } });
    expect(sameCircle(circle(10), rim(10))).toBe(true);
    expect(sameCircle(circle(10), rim(12))).toBe(false);
    expect(sameCircle(circle(10), circle(12))).toBe(true);
  });

  it("points at the circle along a line through its centre", () => {
    const inside = dimensionShape(made(measureCircle(circle(20), 1)!, [5, 0]));
    expect(inside.arrows.map(({ tip }) => Math.round(tip.x))).toEqual([20, -20]);
    const small = dimensionShape(made(measureCircle(circle(2), 1)!, [12, 0]));
    expect(small.arrows).toEqual([{ tip: { x: 2, y: 0 }, back: { x: 1, y: 0 } }]);
    // The value of an arc's radius can't leave the arc's own directions.
    const quarter = made(measureCircle(circle(10, [0, -Math.PI / 4, -Math.PI / 2]), 1)!);
    const { offsetX, offsetY } = movedTo(quarter, -5, -30);
    expect(offsetX).toBeCloseTo(0);
    expect(offsetY).toBeCloseTo(-Math.hypot(5, 30));
  });

  it("keeps its value as far from the circle when that grows", () => {
    const before = made(measureCircle(circle(10), 1)!, [18, 0]);
    expect(keptOffset(before, measureCircle(circle(15), 1)!).offsetX).toBeCloseTo(23);
  });
});

it("writes values the way drawings do", () => {
  expect(dimensionText({ kind: "radius" }, 5)).toBe("R5.00");
  expect(dimensionText({ kind: "horizontal", diametral: true }, 10)).toBe("⌀10.00");
  expect(dimensionText({ kind: "linear" }, 10)).toBe("10.00");
  expect(dimensionText({ kind: "angle" }, 32.4666)).toBe("32.47°");
  expect(dimensionText({ kind: "angle" }, 45.0000001)).toBe("45°");
});
