import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { analyseAssembly } from "@/assembly/mates";
import { transformToMatrix } from "@/assembly/transforms";
import { DOCUMENT_FORMAT_VERSION, validateSavedDocument } from "@/io/documentValidation";
import { loadPartMesh } from "@/kernel/componentLoader";
import { initKernel } from "@/kernel/occ";
import type { MeshData } from "@/kernel/rebuild";
import { activeTabIdNow, sourceKeyOf, useAssemblyStore } from "@/state/assemblyStore";
import { createDocument, useDocumentStore } from "@/state/documentStore";
import { useGeometryStore } from "@/state/geometryStore";
import { mateSessionNow } from "@/state/mateStore";
import { edgeRefFromMesh, faceRefFromMesh } from "@/topology/meshRefs";
import type { MateEnd, MateKind } from "@/types/document";
import { Box3, Vector3 } from "three";

import { activeMeshOf, moveComponent, pickMateEnd, removeMate, settleAssembly, startMate, updateMate } from "./mateCommands";

/** Real parts from the real kernel, mated through the same calls the viewport makes. */

/** A 40×40 plate of the given height with a 10 mm bore through its middle at (20, 20). */
async function plate(height: number, bored = true): Promise<MeshData> {
  const corners = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const base = { suppressed: false, isDefault: false };
  const features = [
    { ...base, id: "body", name: "body", kind: "extrude", parents: ["s"], parameters: { depth: height, endCondition: "blind", operation: "join" } },
    { ...base, id: "bore", name: "bore", kind: "cut-extrude", parents: ["c"], suppressed: !bored, parameters: { depth: height, endCondition: "through-all", operation: "cut" } },
  ];
  const empty = { constraints: [], dimensions: [] };
  const sketches = {
    s: {
      ...empty,
      id: "s",
      planeId: "plane-front",
      points: corners.map(([x, y], i) => ({ id: `p${i}`, x, y })),
      entities: corners.map((_, i) => ({ id: `l${i}`, kind: "line", start: `p${i}`, end: `p${(i + 1) % 4}`, construction: false })),
    },
    c: {
      ...empty,
      id: "c",
      planeId: "plane-front",
      points: [{ id: "cp", x: 20, y: 20 }],
      entities: [{ id: "cc", kind: "circle", center: "cp", radius: 5, construction: false }],
    },
  };
  const file = JSON.stringify({
    formatVersion: DOCUMENT_FORMAT_VERSION,
    unitSystem: "MMGS",
    document: { id: "doc", name: "Plate", kind: "part", features, rollbackIndex: features.length },
    sketches,
  });
  return (await loadPartMesh(file, "Plate.mabucad")).mesh;
}

const source = { fileName: "Plate.mabucad", path: null };
const store = () => useDocumentStore.getState();
const assembly = () => store().document.assembly!;
const mates = () => assembly().mates ?? [];
const place = (id: string, mesh: MeshData) =>
  useAssemblyStore.getState().seedComponent(activeTabIdNow(), id, sourceKeyOf(source), mesh);

function insert(mesh: MeshData, position: [number, number, number]): string {
  const id = store().addComponent(source, "Plate", position)!;
  place(id, mesh);
  return id;
}

/** The flat face with this outward normal in the part's own coordinates. */
function face(id: string, mesh: MeshData, normal: [number, number, number]): MateEnd {
  const group = mesh.faceGroups.find(
    (g) => g.type === "PLANE" && new Vector3(...g.axis!.direction).distanceTo(new Vector3(...normal)) < 1e-6,
  )!;
  return { componentId: id, ref: faceRefFromMesh(mesh, group.id)! };
}
const bore = (id: string, mesh: MeshData): MateEnd => ({
  componentId: id,
  ref: faceRefFromMesh(mesh, mesh.faceGroups.find((g) => g.type === "CYLINDRE")!.id)!,
});

function mate(kind: MateKind, a: MateEnd, b: MateEnd) {
  startMate(kind);
  pickMateEnd(a);
  pickMateEnd(b);
}
const boxOf = (id: string) => {
  const component = assembly().components.find((c) => c.id === id)!;
  return new Box3().setFromArray(activeMeshOf()(id)!.positions).applyMatrix4(transformToMatrix(component.transform));
};
const cornerOf = (id: string) => boxOf(id).min.toArray().map((value) => Math.round(value) || 0);
const freedom = (id: string) => analyseAssembly(assembly(), activeMeshOf()).freedom.get(id);
const status = () => mates().map((m) => analyseAssembly(assembly(), activeMeshOf()).status.get(m.id));

describe("mates between real parts", () => {
  let thin: MeshData;
  let thick: MeshData;
  let base: string;
  let part: string;

  beforeAll(async () => {
    await initKernel();
    thin = await plate(10);
    thick = await plate(25);
  }, 30_000);

  beforeEach(() => {
    store().loadDocument(createDocument("assembly", "Assembly1"));
    base = insert(thin, [0, 0, 0]);
    part = insert(thin, [70, 5, 3]);
  });

  /** Stacks `part` on `base`, bore over bore. */
  const stack = () => {
    mate("coincident", face(part, thin, [0, 0, -1]), face(base, thin, [0, 0, 1]));
    mate("concentric", bore(part, thin), bore(base, thin));
  };

  it("stacks two plates and counts what is left to move", () => {
    mate("coincident", face(part, thin, [0, 0, -1]), face(base, thin, [0, 0, 1]));
    expect(boxOf(part).min.z).toBeCloseTo(10, 5);
    expect(boxOf(part).min.x).toBeCloseTo(70, 5); // slid nowhere
    expect(freedom(part)).toBe(3);

    mate("concentric", bore(part, thin), bore(base, thin));
    expect(boxOf(part).min.x).toBeCloseTo(0, 5);
    expect(freedom(part)).toBe(1);

    mate("parallel", face(part, thin, [1, 0, 0]), face(base, thin, [1, 0, 0]));
    expect(freedom(part)).toBe(0);
    expect(mates().map((m) => m.name)).toEqual(["Coincident1", "Concentric1", "Parallel1"]);
    expect(mateSessionNow()?.selectedId).toBe(mates()[2]!.id);
    expect(status()).toEqual(["ok", "ok", "ok"]);
  });

  it("is one undo step, mate and move together", () => {
    const { length } = store().past;
    mate("coincident", face(part, thin, [0, 0, -1]), face(base, thin, [0, 0, 1]));
    expect(store().past.length).toBe(length + 1);
    store().undo();
    expect(mates()).toEqual([]);
    expect(boxOf(part).min.z).toBeCloseTo(3, 5);
  });

  it("starts a distance at what it is now, and takes a new value or refuses it", () => {
    mate("distance", face(part, thin, [0, 0, -1]), face(base, thin, [0, 0, 1]));
    const [gap] = mates();
    expect(boxOf(part).min.z).toBeCloseTo(3, 5);
    expect(updateMate(gap!.id, { value: Math.sign(gap!.value!) * -12 })).toBe(true);
    expect(Math.abs(boxOf(part).min.z - 10)).toBeCloseTo(12, 5);

    mate("coincident", face(part, thin, [0, 1, 0]), face(base, thin, [0, 1, 0]));
    const before = assembly();
    mate("angle", face(part, thin, [0, 0, 1]), face(base, thin, [0, 0, 1]));
    expect(updateMate(mates()[2]!.id, { value: 30 })).toBe(false); // the faces must stay parallel
    expect(assembly().components).toEqual(before.components);
    expect(useGeometryStore.getState().toast).toMatch(/can't hold together/);
  });

  it("adds a distance to a part that can no longer move", () => {
    store().setComponentTransform(part, { position: [70, 5, 3.1234567], quaternion: [0, 0, 0, 1] });
    mate("lock", { componentId: part }, { componentId: base });
    expect(freedom(part)).toBe(0);
    mate("distance", face(part, thin, [0, 0, -1]), face(base, thin, [0, 0, -1]));
    expect(mates()).toHaveLength(2);
    expect(boxOf(part).min.z).toBeCloseTo(3.1234567, 5);
  });

  it("flips a part over", () => {
    stack();
    expect(updateMate(mates()[0]!.id, { aligned: true })).toBe(false); // the bores would disagree
    removeMate(mates()[1]!.id);
    expect(updateMate(mates()[0]!.id, { aligned: true })).toBe(true);
    expect(boxOf(part).max.z).toBeCloseTo(10, 5);
  });

  it("drags a mated part only where its mates let it", () => {
    stack();
    const { transform } = assembly().components[1]!;
    expect(moveComponent(part, { ...transform, position: [15, 0, 40] })).toBe(false);
    expect(cornerOf(part)).toEqual([0, 0, 10]);

    removeMate(mates()[1]!.id);
    expect(moveComponent(part, { ...transform, position: [15, -8, 40] })).toBe(true);
    expect(cornerOf(part)).toEqual([15, -8, 10]);
  });

  it("locks two parts together, so one carries the other", () => {
    const rider = insert(thin, [70, 5, 30]);
    mate("lock", { componentId: rider }, { componentId: part });
    const { transform } = assembly().components[1]!;
    moveComponent(part, { ...transform, position: [100, 0, 0] });
    expect(cornerOf(rider)).toEqual([100, 0, 27]);
  });

  it("follows a part that was edited, without an undo step", () => {
    stack();
    const { length } = store().past;
    place(base, thick);
    settleAssembly();
    expect(boxOf(part).min.z).toBeCloseTo(25, 5);
    expect(store().past.length).toBe(length);
    const settled = assembly();
    settleAssembly();
    expect(assembly()).toBe(settled); // nothing more to do
  });

  it("flags a mate whose face is gone and keeps the part in place", async () => {
    stack();
    const before = assembly().components;
    place(base, await plate(10, false));
    settleAssembly();
    expect(status()).toEqual(["ok", "lost"]);
    expect(assembly().components).toEqual(before);
  });

  it("refuses picks that can't work", () => {
    startMate("concentric");
    pickMateEnd(face(part, thin, [0, 0, 1]));
    expect(mateSessionNow()?.picking?.first).toBeNull();
    pickMateEnd(bore(part, thin));
    pickMateEnd(bore(part, thin)); // the same component twice
    expect(mates()).toEqual([]);
    pickMateEnd(bore(base, thin));
    expect(mates()).toHaveLength(1);

    store().updateComponent(part, { grounded: true });
    mate("coincident", face(part, thin, [0, 0, -1]), face(base, thin, [0, 0, 1]));
    expect(mates()).toHaveLength(1);
  });

  it("mates circular edges, and drops mates with their component", () => {
    const rim = (id: string): MateEnd => ({
      componentId: id,
      ref: edgeRefFromMesh(thin, thin.edgeGroups.find((g) => g.type === "CIRCLE")!.id)!,
    });
    mate("concentric", rim(part), rim(base));
    expect(boxOf(part).min.x).toBeCloseTo(0, 5);
    expect(validateSavedDocument({ formatVersion: DOCUMENT_FORMAT_VERSION, unitSystem: "MMGS", document: store().document, sketches: {} }).ok).toBe(true);
    store().removeComponent(part);
    expect(mates()).toEqual([]);
  });
});
