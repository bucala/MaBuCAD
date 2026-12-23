import { measureVolume } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import { facePlaneFromMesh, followingPlaneSpec } from "@/sketch/facePlane";
import type { Sketch, SketchEntity } from "@/sketch/types";
import { edgeRefFromMesh, faceRefFromMesh, groupForRef } from "@/topology/meshRefs";
import type { TopoRef } from "@/topology/topoRef";
import type { Feature, FeatureParameters } from "@/types/document";

import { initKernel } from "./occ";
import { __clearRebuildCacheForTesting, getCurrentShape, rebuildDocument, type MeshData } from "./rebuild";

/**
 * A picked face, edge or axis must still mean the same thing after the part changes. Each
 * test picks on one version of a part the way the viewport does, changes a dimension or the
 * history, and measures that the feature still acts on the same place.
 */

type P = [number, number];
const FRONT = "plane-front";

function polygon(id: string, corners: P[], planeId = FRONT): Sketch {
  const points = corners.map(([x, y], i) => ({ id: `${id}-p${i}`, x, y }));
  return {
    id,
    planeId,
    points,
    entities: points.map((point, i) => ({
      id: `${id}-l${i}`,
      kind: "line",
      start: point.id,
      end: points[(i + 1) % points.length]!.id,
      construction: false,
    })),
    constraints: [],
    dimensions: [],
  };
}
const rect = (id: string, x0: number, y0: number, x1: number, y1: number, planeId = FRONT) =>
  polygon(id, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], planeId);

function withPoint(id: string, x: number, y: number, entity: (point: string) => SketchEntity, planeId = FRONT): Sketch {
  return { id, planeId, points: [{ id: `${id}-p`, x, y }], entities: [entity(`${id}-p`)], constraints: [], dimensions: [] };
}
const circle = (id: string, x: number, y: number, radius: number, planeId = FRONT) =>
  withPoint(id, x, y, (center) => ({ id: `${id}-c`, kind: "circle", center, radius, construction: false }), planeId);
const hole = (id: string, x: number, y: number, planeId = FRONT) =>
  withPoint(id, x, y, (at) => ({ id: `${id}-h`, kind: "point", at }) as SketchEntity, planeId);

const feature = (id: string, kind: Feature["kind"], parents: string[], parameters: FeatureParameters = {}): Feature => ({
  id,
  kind,
  name: id,
  suppressed: false,
  isDefault: false,
  parents,
  parameters,
});
const boss = (id: string, sketch: string, depth: number, more: FeatureParameters = {}) =>
  feature(id, "extrude", [sketch], { depth, endCondition: "blind", operation: "join", ...more });
const cut = (id: string, sketch: string, depth: number, more: FeatureParameters = {}) =>
  feature(id, "cut-extrude", [sketch], { depth, endCondition: "blind", operation: "cut", ...more });

async function rebuild(features: Feature[], sketches: Sketch[]) {
  __clearRebuildCacheForTesting();
  const result = await rebuildDocument(features, Object.fromEntries(sketches.map((s) => [s.id, s])));
  return { ...result, shape: getCurrentShape() };
}
async function build(features: Feature[], sketches: Sketch[]) {
  const { errors, shape, mesh, planeFrames } = await rebuild(features, sketches);
  expect(errors).toEqual({});
  return { shape: shape!, mesh: mesh!, volume: measureVolume(shape as never), planeFrames };
}

/** The face facing `normal` whose plane passes through `at`. */
function pickFace(mesh: MeshData, normal: P | number[], at: number[]): TopoRef {
  const group = mesh.faceGroups.find((candidate) => {
    const plane = facePlaneFromMesh(mesh, candidate.id);
    if (!plane) return false;
    const [nx, ny, nz] = normal as number[];
    const facing = plane.normal.x * nx! + plane.normal.y * ny! + plane.normal.z * nz!;
    const offset =
      (at[0]! - plane.point.x) * nx! + (at[1]! - plane.point.y) * ny! + (at[2]! - plane.point.z) * nz!;
    return facing > 1 - 1e-6 && Math.abs(offset) < 1e-4;
  });
  return faceRefFromMesh(mesh, group!.id)!;
}
const pickRound = (mesh: MeshData): TopoRef =>
  faceRefFromMesh(mesh, mesh.faceGroups.find((group) => group.type === "CYLINDRE")!.id)!;

/** The edge whose tessellation has a vertex-pair passing through `at`. */
function pickEdge(mesh: MeshData, at: [number, number, number]): TopoRef {
  const group = mesh.edgeGroups.find((candidate) => {
    for (let i = candidate.start; i + 1 < candidate.start + candidate.count; i += 1) {
      const a = Array.from(mesh.edges.subarray(i * 3, i * 3 + 3));
      const b = Array.from(mesh.edges.subarray(i * 3 + 3, i * 3 + 6));
      const gap = (p: number[], q: number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);
      if (Math.abs(gap(a, at) + gap(at, b) - gap(a, b)) < 1e-4) return true;
    }
    return false;
  });
  return edgeRefFromMesh(mesh, group!.id, at)!;
}

const CORNER = 1 - Math.PI / 4; // area a unit fillet takes off a square corner

beforeAll(async () => {
  await initKernel();
}, 30_000);

describe("edges are found by the faces they join", () => {
  it.each(["fillet", "chamfer"] as const)("%s follows its edge when the part is resized", async (kind) => {
    const before = await build([boss("b", "s", 10)], [rect("s", 0, 0, 20, 20)]);
    const edgeRefs = [pickEdge(before.mesh, [20, 20, 5])];
    const blend = feature("f", kind, [], { radius: 1, distance: 1, edgeRefs });
    // Far beyond any positional tolerance, and taller as well.
    const { volume, shape } = await build([boss("b", "s", 25), blend], [rect("s", 0, 0, 90, 60)]);
    expect(volume).toBeCloseTo(90 * 60 * 25 - (kind === "fillet" ? CORNER : 0.5) * 25, 3);
    expect(shape.boundingBox.bounds[1][0]).toBeCloseTo(90, 1);
  });

  it("keeps the picked half of an edge that a slot splits", async () => {
    const sketch = rect("s", 0, 0, 40, 20);
    const slotted = [boss("b", "s", 10), cut("slot", "k", 10)];
    const before = await build(slotted, [sketch, rect("k", 18, -1, 22, 21)]);
    // Top edge along y = 0, right-hand piece.
    const edgeRefs = [pickEdge(before.mesh, [30, 0, 10])];
    const { volume } = await build(
      [...slotted, feature("f", "fillet", [], { radius: 1, edgeRefs })],
      // The slot moves so that the pick's own position now lies on the *left* piece.
      [sketch, rect("k", 32, -1, 36, 21)],
    );
    expect(volume).toBeCloseTo(36 * 20 * 10 - CORNER * 4, 3);
  });

  it("survives inserting an unrelated feature earlier in the history", async () => {
    const sketches = [rect("s", 0, 0, 40, 20), circle("c", 10, 10, 3)];
    const before = await build([boss("b", "s", 10)], sketches);
    const fillet = feature("f", "fillet", [], { radius: 1, edgeRefs: [pickEdge(before.mesh, [40, 0, 5])] });
    const { volume } = await build([boss("b", "s", 10), cut("h", "c", 10), fillet], sketches);
    expect(volume).toBeCloseTo(8000 - Math.PI * 9 * 10 - CORNER * 10, 3);
  });

  it("reports an edge whose feature is gone", async () => {
    const sketches = [rect("s", 0, 0, 40, 20), rect("t", 10, 5, 20, 15)];
    const before = await build([boss("b", "s", 10), boss("t1", "t", 20)], sketches);
    const fillet = feature("f", "fillet", [], { radius: 1, edgeRefs: [pickEdge(before.mesh, [15, 5, 20])] });
    const { errors, shape } = await rebuild([boss("b", "s", 10), fillet], sketches);
    expect(errors.f).toMatch(/1 of 1 selected edges no longer exist/);
    expect(measureVolume(shape as never)).toBeCloseTo(8000, 3);
  });
});

describe("faces are found by the sketch entity that swept them", () => {
  it("up to surface follows its face", async () => {
    const sketches = (height: number) => [rect("s", 0, 0, 60, 60), rect("t", 0, 0, 10, 10 + height), rect("u", 30, 30, 40, 40)];
    const before = await build([boss("b", "s", 10), boss("t1", "t", 30)], sketches(0));
    const upToFace = pickFace(before.mesh, [0, 0, 1], [5, 5, 30]);
    const post = boss("u1", "u", 1, { endCondition: "up-to-surface", upToFace });
    const { volume } = await build([boss("b", "s", 10), boss("t1", "t", 47), post], sketches(0));
    expect(volume).toBeCloseTo(36_000 + 100 * 37 + 100 * 37, 3);
  });

  it("keeps the far end the far end when the extrude is reversed", async () => {
    const before = await build([boss("b", "s", 10)], [rect("s", 0, 0, 20, 20)]);
    const faceRefs = [pickFace(before.mesh, [0, 0, 1], [0, 0, 10])];
    const shell = feature("sh", "shell", [], { thickness: 2, faceRefs });
    const { shape, mesh } = await build([boss("b", "s", 10, { reversed: true }), shell], [rect("s", 0, 0, 20, 20)]);
    expect(measureVolume(shape as never)).toBeCloseTo(4000 - 16 * 16 * 8, 3);
    // Open at z = -10: the only faces there are the rim, so the floor is at z = -2.
    expect(() => pickFace(mesh, [0, 0, -1], [0, 0, -2])).not.toThrow();
  });

  it("shell opens the picked side faces, after a resize too", async () => {
    const before = await build([boss("b", "s", 20)], [rect("s", 0, 0, 40, 40)]);
    const faceRefs = [pickFace(before.mesh, [1, 0, 0], [40, 0, 0]), pickFace(before.mesh, [0, 0, 1], [0, 0, 20])];
    const shell = feature("sh", "shell", [], { thickness: 2, faceRefs });
    const { volume } = await build([boss("b", "s", 30), shell], [rect("s", 0, 0, 70, 40)]);
    expect(volume).toBeCloseTo(70 * 40 * 30 - 68 * 36 * 28, 3);
  });

  it("draft tilts a picked face about a picked neutral face", async () => {
    const before = await build([boss("b", "s", 20)], [rect("s", 0, 0, 40, 40)]);
    const draft = feature("d", "draft", [], {
      angle: 5,
      faceRefs: [pickFace(before.mesh, [1, 0, 0], [40, 0, 0])],
      neutralFace: pickFace(before.mesh, [0, 0, 1], [0, 0, 20]),
    });
    const { volume } = await build([boss("b", "s", 30), draft], [rect("s", 0, 0, 40, 40)]);
    const wedge = 0.5 * 30 * 30 * Math.tan((5 * Math.PI) / 180) * 40;
    expect(Math.abs(volume - 48_000)).toBeCloseTo(wedge, 2);
  });

  it("names carry through a fillet, a shell and a pattern", async () => {
    const sketches = [rect("s", 0, 0, 80, 40), rect("t", 5, 5, 15, 15)];
    const history = [
      boss("b", "s", 10),
      boss("peg", "t", 25),
      feature("row", "linear-pattern", ["peg"], { count: 3, distance: 25, axis: "x" }),
      feature("round", "fillet", [], { radius: 1 }),
    ];
    const { mesh } = await build(history, sketches);
    for (const x of [10, 35, 60]) {
      const ref = pickFace(mesh, [0, 0, 1], [x, 10, 25]);
      expect(ref.names[0]![0]).toMatch(/peg:end$/);
    }
    // Every face and edge has a name, and each resolves back to itself.
    for (const group of mesh.faceGroups) {
      expect(group.names![0]!.length).toBeGreaterThan(0);
      expect(groupForRef(mesh, faceRefFromMesh(mesh, group.id)!, () => null)).toBe(group.id);
    }
    for (const group of mesh.edgeGroups) {
      expect(groupForRef(mesh, edgeRefFromMesh(mesh, group.id)!, () => null)).toBe(group.id);
    }
  });
});

describe("axes and planes taken from the model", () => {
  const plate = rect("s", -50, -50, 50, 50);
  const HOLE = Math.PI * 4;

  it("a bolt circle turns about a picked bore, wherever it moves", async () => {
    const base = (x: number) => [plate, circle("bore", x, 0, 8), hole("at", x + 20, 0)];
    const history = [boss("b", "s", 10), cut("c", "bore", 10), feature("h", "hole", ["at"], { radius: 2, endCondition: "through-all" })];
    const before = await build(history.slice(0, 2), base(0));
    const ring = feature("ring", "circular-pattern", ["h"], { count: 4, angle: 360, axis: "z", axisRef: pickRound(before.mesh) });
    const { volume, shape } = await build([...history, ring], base(12));
    expect(volume).toBeCloseTo(100_000 - Math.PI * 64 * 10 - 4 * HOLE * 10, 2);
    const wall = shape.faces.filter((f) => f.geomType === "CYLINDRE").map((f) => f.center);
    expect(wall.some((c) => Math.abs(c.x - 12) < 2.1 && c.y > 17)).toBe(true);
  });

  it("a row runs along a picked slanted edge, and can be reversed", async () => {
    const slanted = polygon("s", [[0, 0], [60, 0], [60, 20], [0, 80]]);
    const sketches = [slanted, circle("p", 50, 12, 2)];
    const before = await build([boss("b", "s", 5)], sketches);
    const axisRef = pickEdge(before.mesh, [30, 50, 5]);
    const direction = axisRef.direction!;
    const row = (reversed: boolean) =>
      feature("row", "linear-pattern", ["c"], { count: 3, distance: 10, axis: "x", axisRef, reversed });
    // One way stays on the plate; the other walks off it after the first copy.
    const volumes = [];
    for (const reversed of [false, true]) {
      volumes.push((await build([boss("b", "s", 5), cut("c", "p", 5), row(reversed)], sketches)).volume);
    }
    expect(Math.abs(direction[0])).toBeCloseTo(Math.SQRT1_2, 6);
    expect(Math.min(...volumes)).toBeCloseTo(before.volume - 3 * HOLE * 5, 3);
    expect(Math.max(...volumes)).toBeGreaterThan(Math.min(...volumes) + 1);
  });

  it("mirrors across a picked face and across a reference plane", async () => {
    const sketches = (width: number) => [rect("s", 0, 0, width, 20)];
    const before = await build([boss("b", "s", 10)], sketches(30));
    const face = feature("m", "mirror", ["b"], { axis: "x", axisRef: pickFace(before.mesh, [1, 0, 0], [30, 0, 0]) });
    const doubled = await build([boss("b", "s", 10), face], sketches(45));
    expect(doubled.volume).toBeCloseTo(2 * 45 * 20 * 10, 3);
    expect(doubled.shape.boundingBox.bounds[1][0]).toBeCloseTo(90, 3);

    const plane = feature("rp", "reference-plane", ["plane-right"], { distance: 40 });
    const across = await build([boss("b", "s", 10), plane, feature("m", "mirror", ["b"], { axis: "x", planeId: "rp" })], sketches(30));
    expect(across.shape.boundingBox.bounds[1][0]).toBeCloseTo(80, 3);
    const gone = await rebuild([boss("b", "s", 10), feature("m", "mirror", ["b"], { planeId: "rp" })], sketches(30));
    expect(gone.errors.m).toMatch(/no longer exists/);
  });
});

describe("a plane on a face follows the face", () => {
  const setup = async () => {
    const before = await build([boss("b", "s", 10)], [rect("s", 0, 0, 40, 40)]);
    const ref = pickFace(before.mesh, [0, 0, 1], [0, 0, 10]);
    const group = groupForRef(before.mesh, ref, () => null)!;
    const spec = followingPlaneSpec(facePlaneFromMesh(before.mesh, group)!, ref);
    return feature("rp", "reference-plane", spec.parents, spec.parameters);
  };

  it("carries the sketch, and what is built on it, up with the part", async () => {
    const plane = await setup();
    const sketches = [rect("s", 0, 0, 40, 40), rect("t", 10, 10, 20, 20, "rp")];
    const same = await build([boss("b", "s", 10), plane, boss("p", "t", 5)], sketches);
    expect(same.planeFrames).toBeUndefined();
    expect(same.volume).toBeCloseTo(16_000 + 500, 3);

    const taller = await build([boss("b", "s", 35), plane, boss("p", "t", 5)], sketches);
    expect(taller.planeFrames!.rp!.origin).toEqual([0, 0, 35]);
    expect(taller.volume).toBeCloseTo(56_000 + 500, 3);
    expect(taller.shape.boundingBox.bounds[1][2]).toBeCloseTo(40, 3);

    // Resumed from the cache, the plane is still where the replay found it.
    const again = await rebuildDocument(
      [boss("b", "s", 35), plane, boss("p", "t", 9)],
      Object.fromEntries(sketches.map((s) => [s.id, s])),
    );
    expect(again.planeFrames!.rp!.origin).toEqual([0, 0, 35]);
    expect(getCurrentShape()!.boundingBox.bounds[1][2]).toBeCloseTo(44, 3);
  });

  it("stays put and says so when the face is gone", async () => {
    const plane = await setup();
    const { errors } = await rebuild(
      [boss("other", "s2", 10), plane, boss("p", "t", 5)],
      [rect("s2", 0, 0, 40, 40), rect("t", 10, 10, 20, 20, "rp")],
    );
    expect(errors.rp).toMatch(/stays where it was/);
    expect(errors.p).toBeUndefined();
  });
});

describe("every feature kind names what it makes", () => {
  const line = (id: string, a: P, b: P, planeId = FRONT, construction = false): Sketch => ({
    id,
    planeId,
    points: [a, b].map(([x, y], i) => ({ id: `${id}-p${i}`, x, y })),
    entities: [{ id: `${id}-l`, kind: "line", start: `${id}-p0`, end: `${id}-p1`, construction }],
    constraints: [],
    dimensions: [],
  });
  const plate = rect("s", -40, -40, 40, 40);
  const cases: [string, Feature[], Sketch[]][] = [
    ["revolve", [feature("r", "revolve", ["v"], { angle: 270 })], [rect("v", 10, 0, 20, 15)]],
    ["full revolve", [feature("r", "revolve", ["v"], { angle: 360 })], [rect("v", 10, 0, 20, 15)]],
    ["sweep", [feature("w", "sweep", ["v", "path"], {})], [circle("v", 0, 0, 4), line("path", [0, 0], [0, 50], "plane-top", true)]],
    [
      "loft",
      [feature("rp", "reference-plane", [FRONT], { distance: 30 }), feature("l", "loft", ["v", "u"], {})],
      [rect("v", -10, -10, 10, 10), rect("u", -5, -5, 5, 5, "rp")],
    ],
    ["rib", [feature("rib", "rib", ["v"], { depth: 10, thickness: 3 })], [line("v", [0, 0], [30, 0])]],
    ...(["counterbore", "countersink"] as const).map((seatType): [string, Feature[], Sketch[]] => [
      `${seatType} hole`,
      [
        boss("b", "s", 20),
        feature("h", "hole", ["at"], {
          radius: 3,
          endCondition: "through-all",
          seatType,
          seatDiameter: 12,
          seatDepthOrAngle: seatType === "counterbore" ? 4 : 90,
        }),
      ],
      [plate, hole("at", 5, 5)],
    ]),
    [
      "shell and draft",
      [boss("b", "s", 20), feature("d", "draft", [], { angle: 4, axis: "x" }), feature("sh", "shell", [], { thickness: 2, axis: "z" })],
      [plate],
    ],
    ["mirror", [boss("b", "v", 10), feature("m", "mirror", ["b"], { axis: "x" })], [rect("v", 5, 0, 20, 15)]],
  ];

  it.each(cases)("%s: each face and edge resolves back to itself", async (_, features, sketches) => {
    const { mesh } = await build(features, sketches);
    for (const group of mesh.faceGroups) {
      expect(group.names![0]!.length).toBeGreaterThan(0);
      expect(groupForRef(mesh, faceRefFromMesh(mesh, group.id)!, () => null)).toBe(group.id);
    }
    for (const group of mesh.edgeGroups) {
      expect(groupForRef(mesh, edgeRefFromMesh(mesh, group.id)!, () => null)).toBe(group.id);
    }
  });
});

describe("imported bodies", () => {
  it("resolves an imported body's faces by their place in the file", async () => {
    // Same feature id, same B-Rep, so the same names on every load.
    const { shape } = await build([boss("b", "s", 10)], [rect("s", 0, 0, 20, 20)]);
    const imported = feature("i", "imported", [], { importedBrep: (shape as unknown as { serialize: () => string }).serialize() });
    const { mesh } = await build([imported], []);
    const edgeRefs = [pickEdge(mesh, [20, 20, 5])];
    const { volume } = await build([imported, feature("f", "fillet", [], { radius: 1, edgeRefs })], []);
    expect(volume).toBeCloseTo(4000 - CORNER * 10, 3);
  });
});
