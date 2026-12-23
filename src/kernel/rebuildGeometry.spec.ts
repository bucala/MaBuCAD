import { measureVolume } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import { pointOnPlanarFace, facePlaneFromMesh } from "@/sketch/facePlane";
import type { Sketch, SketchEntity, SketchPoint } from "@/sketch/types";
import type { Feature, FeatureParameters } from "@/types/document";

import { initKernel } from "./occ";
import { __clearRebuildCacheForTesting, getCurrentShape, rebuildDocument, type Solid } from "./rebuild";

/**
 * What each feature actually builds, checked by volume and extents on the real kernel. A
 * feature that quietly builds the wrong solid still rebuilds "without errors", so nothing
 * weaker than a measurement catches it.
 */

const FRONT = "plane-front";
const RIGHT = "plane-right"; // sketch (x, y) lies at world (0, y, -x)

type P = [number, number];

function sketch(id: string, planeId: string, points: P[], entities: (ids: string[]) => SketchEntity[]): Sketch {
  const pool: SketchPoint[] = points.map(([x, y], i) => ({ id: `${id}-p${i}`, x, y }));
  return { id, planeId, points: pool, entities: entities(pool.map((p) => p.id)), constraints: [], dimensions: [] };
}

function polygon(id: string, corners: P[], planeId = FRONT): Sketch {
  return sketch(id, planeId, corners, (ids) =>
    ids.map((start, i) => ({ id: `${id}-l${i}`, kind: "line", start, end: ids[(i + 1) % ids.length]!, construction: false })),
  );
}

const rect = (id: string, x0: number, y0: number, x1: number, y1: number, planeId = FRONT) =>
  polygon(id, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], planeId);

function circles(id: string, list: [number, number, number][], planeId = FRONT): Sketch {
  return sketch(id, planeId, list.map(([x, y]) => [x, y]), (ids) =>
    ids.map((center, i) => ({ id: `${id}-c${i}`, kind: "circle", center, radius: list[i]![2], construction: false })),
  );
}

const holes = (id: string, at: P[], planeId = FRONT) =>
  sketch(id, planeId, at, (ids) => ids.map((point, i) => ({ id: `${id}-h${i}`, kind: "point", at: point }) as SketchEntity));

const pathLine = (id: string, from: P, to: P, planeId: string) =>
  sketch(id, planeId, [from, to], ([start, end]) => [
    { id: `${id}-l`, kind: "line", start: start!, end: end!, construction: true },
  ]);

function feature(id: string, kind: Feature["kind"], parents: string[], parameters: FeatureParameters = {}): Feature {
  return { id, kind, name: id, suppressed: false, isDefault: false, parents, parameters };
}

const byId = (...list: Sketch[]) => Object.fromEntries(list.map((s) => [s.id, s]));

async function rebuild(features: Feature[], sketches: Sketch[]) {
  __clearRebuildCacheForTesting();
  const result = await rebuildDocument(features, byId(...sketches));
  return { ...result, shape: getCurrentShape() };
}

async function build(features: Feature[], sketches: Sketch[]) {
  const { errors, shape, mesh } = await rebuild(features, sketches);
  expect(errors).toEqual({});
  return { shape: shape!, mesh: mesh!, volume: measureVolume(shape as never) };
}

function expectBounds(shape: Solid, min: number[], max: number[]) {
  const bounds = shape.boundingBox.bounds;
  for (let i = 0; i < 3; i += 1) {
    expect(bounds[0][i]).toBeCloseTo(min[i]!, 3);
    expect(bounds[1][i]).toBeCloseTo(max[i]!, 3);
  }
}

const block = (depth = 10) => feature("block", "extrude", ["plate"], { depth, endCondition: "blind", operation: "join" });
const plate = rect("plate", -50, -50, 50, 50);
const drill = (parameters: FeatureParameters = {}) =>
  feature("drill", "hole", ["at"], { radius: 5, depth: 10, endCondition: "through-all", ...parameters });
const HOLE = Math.PI * 25;

beforeAll(async () => {
  await initKernel();
}, 30_000);

describe("fillet and chamfer picks", () => {
  const box = (width: number) => rect("plate", 0, 0, width, 20);
  const pick: [number, number, number][] = [[20, 20, 5]];

  it("rounds only the picked edge", async () => {
    const { volume, shape } = await build([block(), feature("f", "fillet", [], { radius: 1, edgePoints: pick })], [box(20)]);
    expect(volume).toBeCloseTo(4000 - (1 - Math.PI / 4) * 10, 4);
    expect(shape.faces).toHaveLength(7);
  });

  it.each(["fillet", "chamfer"] as const)("reports a lost pick and leaves the body alone (%s)", async (kind) => {
    const { errors, shape } = await rebuild(
      [block(), feature("f", kind, [], { radius: 1, distance: 1, edgePoints: pick })],
      [box(30)],
    );
    expect(errors.f).toMatch(/no longer exist/);
    expect(measureVolume(shape as never)).toBeCloseTo(6000, 4);
  });
});

describe("end conditions", () => {
  it("through all ignores depth and clears the whole body, both ways", async () => {
    const cut = feature("cut", "cut-extrude", ["c"], { depth: 1, endCondition: "through-all", operation: "cut" });
    const { volume } = await build([block(200), cut], [plate, circles("c", [[0, 0, 5]])]);
    expect(volume).toBeCloseTo(2_000_000 - HOLE * 200, 2);

    const both = feature("block", "extrude", ["plate"], { depth: 200, endCondition: "mid-plane", operation: "join" });
    const middle = await build([both, cut], [plate, circles("c", [[0, 0, 5]])]);
    expect(middle.volume).toBeCloseTo(2_000_000 - HOLE * 200, 2);
  });

  it("a through-all hole clears an 800 mm body", async () => {
    const { volume } = await build([block(800), drill()], [plate, holes("at", [[0, 0]])]);
    expect(volume).toBeCloseTo(8_000_000 - HOLE * 800, 1);
  });

  it("a through-all boss stops at the body's extents", async () => {
    const boss = feature("boss", "extrude", ["side"], { depth: 5, endCondition: "through-all", operation: "join" });
    const { shape, volume } = await build([block(40), boss], [plate, rect("side", 50, 0, 60, 10)]);
    expectBounds(shape, [-50, -50, 0], [60, 50, 40]);
    expect(volume).toBeCloseTo(400_000 + 4000, 3);
  });

  it("up to surface ends on the picked face", async () => {
    // A 10 mm plate with a 30 mm tower; a second boss beside it rises to the tower's top.
    const tower = feature("tower", "extrude", ["t"], { depth: 30, endCondition: "blind", operation: "join" });
    const sketches = [plate, rect("t", -40, -40, -20, -20), rect("b", 20, 20, 30, 30)];
    const before = await build([block(), tower], sketches);
    const top = before.mesh.faceGroups.find((g) => {
      const face = facePlaneFromMesh(before.mesh, g.id);
      return face && face.normal.z > 0.99 && Math.abs(face.point.z - 30) < 1e-6;
    })!;
    const upToFace = pointOnPlanarFace(before.mesh, top.id)!;

    const boss = feature("boss", "extrude", ["b"], { depth: 3, endCondition: "up-to-surface", operation: "join", upToFace });
    const { volume } = await build([block(), tower, boss], sketches);
    expect(volume).toBeCloseTo(before.volume + 100 * 20, 3);

    // The face moved: an error, not a stale length.
    const taller = { ...tower, parameters: { ...tower.parameters, depth: 35 } };
    expect((await rebuild([block(), taller, boss], sketches)).errors.boss).toMatch(/no longer exists/);
  });

  it("up to surface follows a tilted face", async () => {
    // A wedge whose top runs from height 10 at x=0 to height 30 at x=40, seen from Front.
    const wedge = polygon("w", [[0, 0], [40, 0], [40, 30], [0, 10]]);
    const body = feature("body", "extrude", ["w"], { depth: 20, endCondition: "blind", operation: "join" });
    const before = await build([body], [wedge]);
    const slanted = before.mesh.faceGroups.find((g) => {
      const n = facePlaneFromMesh(before.mesh, g.id)!.normal;
      return n.y > 0.5 && n.y < 0.99;
    })!;
    const upToFace = pointOnPlanarFace(before.mesh, slanted.id)!;

    // Sketched on Top (local (x, y) -> world (x, 0, -y)), beside the wedge, x 10..20.
    const boss = feature("boss", "extrude", ["b"], { endCondition: "up-to-surface", operation: "join", upToFace });
    const { volume, shape } = await build([body, boss], [wedge, rect("b", 10, 0, 20, 5, "plane-top")]);
    // Mean height over x 10..20 is 17.5; the boss is 10 x 5 in plan.
    expect(volume).toBeCloseTo(before.volume + 10 * 5 * 17.5, 3);
    expectBounds(shape, [0, 0, -5], [40, 30, 20]);
  });

  it("up to surface without a face is an error, not a blind extrude", async () => {
    const cut = feature("cut", "cut-extrude", ["c"], { depth: 3, endCondition: "up-to-surface", operation: "cut" });
    const { errors, shape } = await rebuild([block(), cut], [plate, circles("c", [[0, 0, 5]])]);
    expect(errors.cut).toMatch(/Select a flat face/);
    expect(measureVolume(shape as never)).toBeCloseTo(100_000, 3);
  });

  it.each([false, true])("a blind profile hole runs the full depth (reversed: %s)", async (reversed) => {
    const tube = feature("tube", "extrude", ["ring"], { depth: 20, endCondition: "blind", reversed, operation: "join" });
    const { volume } = await build([tube], [circles("ring", [[0, 0, 5], [0, 0, 3]])]);
    expect(volume).toBeCloseTo(Math.PI * 16 * 20, 3);
  });
});

describe("patterns", () => {
  const ring = (parameters: FeatureParameters = {}) =>
    feature("ring", "circular-pattern", ["drill"], { count: 6, angle: 360, axis: "z", ...parameters });

  it("makes a bolt circle about its centre", async () => {
    const atOrigin = await build([block(), drill(), ring({ patternCentre: [0, 0, 0] })], [plate, holes("at", [[30, 0]])]);
    expect(atOrigin.volume).toBeCloseTo(100_000 - 6 * HOLE * 10, 2);

    const offset = await build([block(), drill(), ring({ patternCentre: [10, 5, 0] })], [plate, holes("at", [[30, 5]])]);
    expect(offset.volume).toBeCloseTo(100_000 - 6 * HOLE * 10, 2);
  });

  it("reports copies that land on the original (documents without a centre)", async () => {
    const { errors } = await rebuild([block(), drill(), ring()], [plate, holes("at", [[30, 0]])]);
    expect(errors.ring).toMatch(/set the pattern's centre/);
  });

  it("patterns and mirrors a pattern", async () => {
    const row = feature("row", "linear-pattern", ["drill"], { count: 3, distance: 15, axis: "x" });
    const grid = feature("grid", "linear-pattern", ["row"], { count: 2, distance: 15, axis: "y" });
    const at = holes("at", [[-40, 10]]);
    expect((await build([block(), drill(), row, grid], [plate, at])).volume).toBeCloseTo(100_000 - 6 * HOLE * 10, 2);

    const flipped = feature("flip", "mirror", ["row"], { axis: "y" });
    expect((await build([block(), drill(), row, flipped], [plate, at])).volume).toBeCloseTo(100_000 - 6 * HOLE * 10, 2);
  });

  it.each(["fillet", "chamfer", "shell", "draft"] as const)("refuses to copy the whole body for a %s", async (kind) => {
    const dressUp = feature("d", kind, [], { radius: 2, distance: 2, thickness: 2, angle: 3, axis: kind === "draft" ? "x" : "z", edgePoints: [[50, 50, 5]] });
    const pattern = feature("p", "linear-pattern", ["d"], { count: 2, distance: 30, axis: "x" });
    const { errors, shape } = await rebuild([block(), dressUp, pattern], [plate]);
    expect(errors.p).toMatch(/can't be repeated/);
    expect(measureVolume(shape as never)).toBeLessThanOrEqual(100_000);
  });
});

describe("sweep", () => {
  const sweep = feature("sweep", "sweep", ["profile", "path"]);
  const path = pathLine("path", [0, 0], [40, 0], RIGHT); // world z 0 -> -40

  it("keeps the profile's holes", async () => {
    const { volume } = await build([sweep], [circles("profile", [[0, 0, 5], [0, 0, 3]]), path]);
    expect(volume).toBeCloseTo(Math.PI * 16 * 40, 2);
  });

  it("sweeps the profile from where it was drawn, whichever way the path runs", async () => {
    const profile = rect("profile", 0, 0, 10, 4);
    for (const route of [path, pathLine("path", [40, 0], [0, 0], RIGHT)]) {
      const { volume, shape } = await build([sweep], [profile, route]);
      expect(volume).toBeCloseTo(1600, 3);
      expectBounds(shape, [0, 0, -40], [10, 4, 0]);
    }
  });

  it("follows a curved path", async () => {
    const curve = sketch("path", RIGHT, [[0, 0], [20, 0], [40, 10]], (ids) => [
      { id: "s", kind: "spline", points: ids, construction: false },
    ]);
    const tube = await build([sweep], [circles("profile", [[0, 0, 5], [0, 0, 3]]), curve]);
    const rod = await build([sweep], [circles("profile", [[0, 0, 5]]), curve]);
    expect(tube.volume / rod.volume).toBeCloseTo(16 / 25, 3);
    expect(rod.volume).toBeGreaterThan(Math.PI * 25 * 40);
  });

  it("still squares the profile to a path drawn on the same plane", async () => {
    const { volume, shape } = await build([sweep], [rect("profile", -5, -5, 5, 5), pathLine("path", [0, 0], [40, 0], FRONT)]);
    expect(volume).toBeCloseTo(4000, 2);
    expectBounds(shape, [0, -5, -5], [40, 5, 5]);
  });

  it("rejects a path that never touches the profile's plane", async () => {
    const { errors } = await rebuild([sweep], [circles("profile", [[0, 0, 5]]), pathLine("path", [10, 0], [40, 0], RIGHT)]);
    expect(errors.sweep).toMatch(/must lie on the profile/);
  });
});

describe("loft", () => {
  const loft = feature("loft", "loft", ["a", "b"], { depth: 20 });

  it("keeps the profiles' holes, matched by position", async () => {
    const tube = await build([loft], [circles("a", [[0, 0, 5], [0, 0, 3]]), circles("b", [[0, 0, 5], [0, 0, 3]])]);
    expect(tube.volume).toBeCloseTo(Math.PI * 16 * 20, 2);

    // The same two holes listed in opposite order must not cross over.
    const two = await build(
      [loft],
      [
        circles("a", [[0, 0, 20], [-10, 0, 3], [10, 0, 3]]),
        circles("b", [[0, 0, 20], [10, 0, 3], [-10, 0, 3]]),
      ],
    );
    expect(two.volume).toBeCloseTo(Math.PI * (400 - 18) * 20, 1);
  });

  it("rejects profiles with different hole counts", async () => {
    const { errors } = await rebuild([loft], [circles("a", [[0, 0, 5], [0, 0, 3]]), circles("b", [[0, 0, 5]])]);
    expect(errors.loft).toMatch(/same number of holes/);
  });
});

describe("spline profiles", () => {
  const lens = (id: string, extra?: Sketch): Sketch => {
    const base = sketch(id, FRONT, [[0, 0], [20, 0], [10, 15]], ([a, b, top]) => [
      { id: `${id}-l`, kind: "line", start: a!, end: b!, construction: false },
      { id: `${id}-s`, kind: "spline", points: [a!, top!, b!], construction: false },
    ]);
    return extra ? { ...base, points: [...base.points, ...extra.points], entities: [...base.entities, ...extra.entities] } : base;
  };
  const extrude = feature("e", "extrude", ["s"], { depth: 5, endCondition: "blind", operation: "join" });

  it("extrudes a line closed by a spline, with a hole inside it", async () => {
    const solid = await build([extrude], [lens("s")]);
    // More than the triangle the spline bulges out of, less than its bounding rectangle.
    expect(solid.volume).toBeGreaterThan(150 * 5);
    expect(solid.volume).toBeLessThan(300 * 5);

    const drilled = await build([extrude], [lens("s", circles("c", [[10, 6, 2]]))]);
    expect(drilled.volume).toBeCloseTo(solid.volume - Math.PI * 4 * 5, 3);
  });

  it("extrudes a spline closed on itself", async () => {
    const closed = sketch("s", FRONT, [[10, 0], [0, 10], [-10, 0], [0, -10]], (ids) => [
      { id: "loop", kind: "spline", points: [...ids, ids[0]!], construction: false },
    ]);
    const { volume } = await build([extrude], [closed]);
    expect(volume).toBeGreaterThan(200 * 5);
    expect(volume).toBeLessThan(400 * 5);
  });
});

describe("remaining feature kinds", () => {
  it("shell opens the face along its axis", async () => {
    const { volume } = await build([block(20), feature("sh", "shell", [], { thickness: 2, axis: "z" })], [plate]);
    expect(volume).toBeCloseTo(100 * 100 * 20 - 96 * 96 * 18, 2);
  });

  it("draft tapers both walls along its axis, and says so when it can't", async () => {
    const draft = (axis: "x" | "z") => feature("dr", "draft", [], { angle: 3, axis });
    const { volume } = await build([block(20), draft("x")], [plate]);
    expect(volume).toBeCloseTo(200_000 - 2 * 0.5 * 20 * 20 * Math.tan((3 * Math.PI) / 180) * 100, 2);
    expect((await rebuild([block(20), draft("z")], [plate])).errors.dr).toMatch(/square to the pull direction/);
  });

  it("rib is a wall centred on its line", async () => {
    const rib = feature("rib", "rib", ["r"], { thickness: 4, depth: 15, endCondition: "blind" });
    const line = sketch("r", FRONT, [[-20, 0], [20, 0]], ([start, end]) => [
      { id: "l", kind: "line", start: start!, end: end!, construction: false },
    ]);
    const { volume } = await build([block(), rib], [plate, line]);
    expect(volume).toBeCloseTo(100_000 + 40 * 4 * 5, 3);
  });

  it("revolve sweeps its profile's area around the sketch's Y axis", async () => {
    const { volume } = await build([feature("rev", "revolve", ["p"], { angle: 360 })], [rect("p", 10, 0, 15, 8)]);
    expect(volume).toBeCloseTo(Math.PI * (225 - 100) * 8, 2);
  });
});
