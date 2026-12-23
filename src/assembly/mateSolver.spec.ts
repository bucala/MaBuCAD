import { Euler, Quaternion, Vector3 } from "three";
import { describe, expect, it } from "vitest";

import type { ComponentTransform } from "@/types/document";

import {
  brokenMates,
  remainingFreedom,
  solveMates,
  type MateGeometry,
  type PairMate,
  type SolverBody,
  type SolverMate,
} from "./mateSolver";

type V = [number, number, number];
const pose = (position: V, degrees: V = [0, 0, 0]): ComponentTransform => {
  const q = new Quaternion().setFromEuler(new Euler(...(degrees.map((d) => (d * Math.PI) / 180) as V)));
  return { position, quaternion: [q.x, q.y, q.z, q.w] };
};
const body = (id: string, transform = pose([0, 0, 0]), fixed = false): SolverBody => ({
  id,
  transform,
  fixed,
  centre: new Vector3(5, 5, 5),
});
const plane = (point: V, direction: V): MateGeometry => ({
  shape: "plane",
  point: new Vector3(...point),
  direction: new Vector3(...direction),
});
const line = (point: V, direction: V): MateGeometry => ({ ...plane(point, direction), shape: "line" });

/** Faces and an axis of a 10 mm cube with one corner at its origin. */
const TOP = plane([5, 5, 10], [0, 0, 1]);
const BOTTOM = plane([5, 5, 0], [0, 0, -1]);
const RIGHT = plane([10, 5, 5], [1, 0, 0]);
const LEFT = plane([0, 5, 5], [-1, 0, 0]);
const FRONT = plane([5, 0, 5], [0, -1, 0]);
const BORE = line([5, 5, 0], [0, 0, 1]);

const mate = (
  id: string,
  kind: PairMate["kind"],
  [a, geometryA]: [string, MateGeometry],
  [b, geometryB]: [string, MateGeometry],
  more: Partial<Pick<PairMate, "aligned" | "value">> = {},
): SolverMate => ({ id, kind, a, b, geometryA, geometryB, aligned: false, value: 0, ...more });

/** Solves, checks independently that every mate holds, and returns the settled bodies. */
function settle(bodies: SolverBody[], mates: SolverMate[], movers?: string[], mode?: "place" | "drag") {
  const { transforms, unsolved } = solveMates(bodies, mates, movers, mode);
  expect(unsolved).toEqual([]);
  const after = bodies.map((b) => ({ ...b, transform: transforms.get(b.id) ?? b.transform }));
  expect(brokenMates(after, mates)).toEqual([]);
  return Object.fromEntries(after.map((b) => [b.id, b]));
}
const world = (b: SolverBody, geometry: MateGeometry) => {
  const q = new Quaternion(...b.transform.quaternion);
  return {
    point: geometry.point.clone().applyQuaternion(q).add(new Vector3(...b.transform.position)),
    direction: geometry.direction.clone().applyQuaternion(q),
  };
};
const expectAt = (actual: readonly number[], expected: V, digits = 5) =>
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, digits));

const base = body("base", undefined, true);

describe("each kind of mate", () => {
  it("coincident faces touch, moving nothing sideways", () => {
    const { part } = settle([base, body("part", pose([3, 4, 40]))], [mate("m", "coincident", ["base", TOP], ["part", BOTTOM])]);
    expectAt(part!.transform.position, [3, 4, 10]);
    expectAt(part!.transform.quaternion.slice(0, 3), [0, 0, 0]);
  });

  it("turns a tilted component flat onto the face", () => {
    const { part } = settle(
      [base, body("part", pose([30, -20, 60], [50, 20, 10]))],
      [mate("m", "coincident", ["base", TOP], ["part", BOTTOM])],
    );
    expect(world(part!, BOTTOM).direction.z).toBeCloseTo(-1, 6);
    expect(world(part!, BOTTOM).point.z).toBeCloseTo(10, 5);
  });

  it("finds the other side from exactly the wrong way round", () => {
    const { part } = settle(
      [base, body("part", pose([0, 0, 30]))],
      [mate("m", "coincident", ["base", TOP], ["part", BOTTOM], { aligned: true })],
    );
    expect(world(part!, BOTTOM).direction.z).toBeCloseTo(1, 6);
  });

  it("concentric leaves sliding and spinning free", () => {
    const mates = [mate("m", "concentric", ["base", BORE], ["part", BORE], { aligned: true })];
    const start = [base, body("part", pose([30, 7, 25], [20, 10, 0]))];
    const { part } = settle(start, mates);
    const axis = world(part!, BORE);
    expect(axis.direction.z).toBeCloseTo(1, 6);
    expectAt([axis.point.x, axis.point.y], [5, 5, 0]);
    expect(remainingFreedom([base, part!], mates).get("part")).toBe(2);
  });

  it("distance holds the gap, on either side", () => {
    for (const value of [7.5, -4]) {
      const { part } = settle(
        [base, body("part", pose([0, 0, 40]))],
        [mate("m", "distance", ["base", TOP], ["part", BOTTOM], { value })],
      );
      expect(part!.transform.position[2]).toBeCloseTo(10 + value, 5);
    }
  });

  it("distance between axes is measured square to them", () => {
    const mates = [mate("m", "distance", ["base", BORE], ["part", BORE], { aligned: true, value: 25 })];
    const { part } = settle([base, body("part", pose([0, 0, 12]))], mates);
    const { point } = world(part!, BORE);
    expect(Math.hypot(point.x - 5, point.y - 5)).toBeCloseTo(25, 5);
    expect(remainingFreedom([base, part!], mates).get("part")).toBe(3);
  });

  it("slides an edge onto another without swinging the component about it", () => {
    const { part } = settle(
      [base, body("part", pose([30, 4, -7]))],
      [mate("m", "coincident", ["base", line([10, 0, 10], [0, 1, 0])], ["part", line([0, 0, 10], [0, -1, 0])])],
    );
    expectAt(part!.transform.position, [10, 4, 0]);
    expectAt(part!.transform.quaternion.slice(0, 3), [0, 0, 0], 9);
  });

  it("angle and parallel fix only the direction", () => {
    for (const value of [0, 30, 90, 180]) {
      const mates = [mate("m", "angle", ["base", TOP], ["part", TOP], { aligned: true, value })];
      const { part } = settle([base, body("part", pose([50, 0, 0]))], mates);
      expect(world(part!, TOP).direction.z).toBeCloseTo(Math.cos((value * Math.PI) / 180), 6);
      // It turns about its own middle, which stays put.
      expectAt(world(part!, plane([5, 5, 5], [0, 0, 1])).point.toArray(), [55, 5, 5]);
    }
    const mates = [mate("m", "parallel", ["base", TOP], ["part", RIGHT], { aligned: true })];
    const { part } = settle([base, body("part", pose([50, 0, 0], [0, 3, 0]))], mates);
    expect(world(part!, RIGHT).direction.z).toBeCloseTo(1, 6);
    expect(remainingFreedom([base, part!], mates).get("part")).toBe(4);
  });

  it("a line lies in a plane", () => {
    const mates = [mate("m", "coincident", ["base", TOP], ["part", line([0, 0, 0], [1, 0, 0])])];
    const { part } = settle([base, body("part", pose([0, 0, 33], [0, 25, 0]))], mates);
    expect(remainingFreedom([base, part!], mates).get("part")).toBe(4);
  });

  it("lock carries a component along", () => {
    const offset = pose([20, 0, 0], [0, 0, 90]);
    const mates: SolverMate[] = [{ id: "l", kind: "lock", a: "a", b: "b", offset }];
    const { a, b } = settle([body("a", pose([7, 8, 9], [0, 0, 90])), body("b", offset)], mates, ["b"]);
    expectAt(a!.transform.position, [7, 8, 9]);
    expectAt(b!.transform.position, [7, 28, 9]);
    expect(world(b!, RIGHT).direction.x).toBeCloseTo(-1, 6);
  });
});

describe("several mates together", () => {
  const corner = [
    mate("z", "coincident", ["base", TOP], ["part", BOTTOM]),
    mate("x", "coincident", ["base", RIGHT], ["part", LEFT]),
    mate("y", "coincident", ["base", FRONT], ["part", FRONT], { aligned: true }),
  ];

  it("three faces hold a component completely", () => {
    const start = [base, body("part", pose([80, -30, 45], [15, -25, 40]))];
    const { part } = settle(start, corner);
    expectAt(part!.transform.position, [10, 0, 10]);
    expect(remainingFreedom([base, part!], corner).get("part")).toBe(0);
  });

  it("a mate that repeats another is not a conflict and takes no freedom", () => {
    const repeated = [...corner, mate("again", "parallel", ["base", TOP], ["part", TOP], { aligned: true })];
    const { part } = settle([base, body("part", pose([12, 1, 14]))], repeated);
    expect(remainingFreedom([base, part!], repeated.slice(0, 1).concat(repeated.slice(3))).get("part")).toBe(3);
  });

  it("reports a contradiction and moves nothing", () => {
    const impossible = [...corner, mate("gap", "distance", ["base", TOP], ["part", BOTTOM], { value: 5 })];
    const other = body("other", pose([0, 0, 90]));
    const mates = [...impossible, mate("fine", "coincident", ["base", TOP], ["other", BOTTOM])];
    const { transforms, unsolved } = solveMates([base, body("part", pose([10, 0, 10])), other], mates);
    expect(unsolved.sort()).toEqual(["gap", "x", "y", "z"]);
    expect(transforms.has("part")).toBe(false);
    // Something unrelated is still solved.
    expect(transforms.get("other")!.position[2]).toBeCloseTo(10, 5);
  });

  it("moves the named component, not the one it is mated to", () => {
    const start = [body("a", pose([0, 0, 0])), body("b", pose([0, 0, 50]))];
    const { a, b } = settle(start, [mate("m", "coincident", ["a", TOP], ["b", BOTTOM])], ["b"]);
    expectAt(a!.transform.position, [0, 0, 0]);
    expectAt(b!.transform.position, [0, 0, 10]);
  });

  it("leaves what already holds untouched", () => {
    const bodies = [base, body("part", pose([3, 4, 10]))];
    expect(solveMates(bodies, [corner[0]!]).transforms.size).toBe(0);
  });
});

describe("dragging", () => {
  const onTop = [mate("m", "coincident", ["base", TOP], ["part", BOTTOM])];

  it("slides on the face and refuses to lift off", () => {
    const { part } = settle([base, body("part", pose([40, -20, 35]))], onTop, ["part"], "drag");
    expectAt(part!.transform.position, [40, -20, 10]);
  });

  it("swings on a hinge when pulled sideways", () => {
    const hinge = [
      mate("m", "concentric", ["base", line([0, 0, 0], [0, 0, 1])], ["part", line([0, 0, 0], [0, 0, 1])], { aligned: true }),
    ];
    const { part } = settle([base, body("part", pose([-4, 4, 0]))], hinge, ["part"], "drag");
    expect(world(part!, plane([5, 5, 5], [0, 0, 1])).point.x).toBeLessThan(4.5);
  });

  it("pulls along whatever is mated to it", () => {
    const stack = [mate("m", "coincident", ["part", TOP], ["rider", BOTTOM])];
    const { part, rider } = settle(
      [body("part", pose([0, 0, 25])), body("rider", pose([0, 0, 10]))],
      stack,
      ["part"],
      "drag",
    );
    expectAt(part!.transform.position, [0, 0, 25]);
    expectAt(rider!.transform.position, [0, 0, 35]);
  });

  it("follows a crank: the slider moves as the crank turns", () => {
    const pin = (x: number): MateGeometry => line([x, 0, 0], [0, 0, 1]);
    const mates = [
      mate("pivot", "concentric", ["base", pin(0)], ["crank", pin(0)], { aligned: true }),
      mate("big", "concentric", ["crank", pin(20)], ["rod", pin(0)], { aligned: true }),
      mate("small", "concentric", ["rod", pin(50)], ["slider", pin(0)], { aligned: true }),
      mate("rail", "coincident", ["base", plane([0, 0, 0], [0, 1, 0])], ["slider", plane([0, 0, 0], [0, 1, 0])], { aligned: true }),
      ...["crank", "rod", "slider"].map((id) =>
        mate(`flat-${id}`, "coincident", ["base", plane([0, 0, 0], [0, 0, 1])], [id, plane([0, 0, 0], [0, 0, 1])], { aligned: true }),
      ),
    ];
    let bodies = [base, body("crank"), body("rod", pose([20, 0, 0])), body("slider", pose([70, 0, 0]))];
    expect(remainingFreedom(bodies, mates).get("crank")).toBe(1);
    for (let degrees = 6; degrees <= 90; degrees += 6) {
      const turned = bodies.map((b) => (b.id === "crank" ? { ...b, transform: pose([0, 0, 0], [0, 0, degrees]) } : b));
      bodies = Object.values(settle(turned, mates, ["crank"], "drag"));
    }
    const slider = bodies.find((b) => b.id === "slider")!;
    expectAt(slider.transform.position, [Math.sqrt(50 ** 2 - 20 ** 2), 0, 0], 4);
  });
});

it("a chain of forty parts solves quickly enough to drag", () => {
  const bodies = [base, ...Array.from({ length: 40 }, (_, i) => body(`p${i}`, pose([i, 0, 10 * (i + 1) + 3])))];
  const mates = bodies.slice(1).map((b, i) => mate(`m${i}`, "coincident", [bodies[i]!.id, TOP], [b.id, BOTTOM]));
  const started = performance.now();
  const settled = settle(bodies, mates);
  expect(settled.p39!.transform.position[2]).toBeCloseTo(400, 4);
  expect(performance.now() - started).toBeLessThan(2000);
});
