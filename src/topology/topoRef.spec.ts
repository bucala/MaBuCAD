import { describe, expect, it } from "vitest";

import type { MeshData } from "@/kernel/rebuild";

import { applyPick, clearSlot, edgeRefFromMesh, groupForRef, slotRefs } from "./meshRefs";
import { makeTopoRef, matchTopoRef, type TopoCandidate, type TopoRef } from "./topoRef";

const candidate = (names: string[][], near: string[] = [], distance = 0): TopoCandidate => ({
  names,
  near,
  distance: () => distance,
});
const edge = (names: string[][], near: string[] = []) => makeTopoRef("edge", [0, 0, 0], names, near);

describe("matchTopoRef", () => {
  it("finds an edge by its two faces, in either order", () => {
    const ref = edge([["a"], ["b"]]);
    expect(matchTopoRef(ref, [candidate([["a"], ["c"]]), candidate([["b"], ["a"]])])).toBe(1);
  });

  it("matches a face that a merge gave more names", () => {
    expect(matchTopoRef(edge([["a"], ["b"]]), [candidate([["a", "x"], ["b"]])])).toBe(0);
  });

  it("never guesses: one side gone means no match, however close", () => {
    expect(matchTopoRef(edge([["a"], ["b"]]), [candidate([["a"], ["c"]])])).toBe(-1);
    expect(matchTopoRef(edge([["a"], ["b"]]), [])).toBe(-1);
  });

  it("tells split pieces apart by their neighbours first, then by distance", () => {
    const sides = [["a"], ["b"]];
    const pieces = [candidate(sides, ["left"], 1), candidate(sides, ["right"], 9)];
    expect(matchTopoRef(edge(sides, ["right"]), pieces)).toBe(1);
    expect(matchTopoRef(edge(sides), pieces)).toBe(0);
  });
});

/** Two straight edges side by side: x 0–1 at y = 0, and at y = 1. */
const mesh = {
  positions: new Float32Array(),
  normals: new Float32Array(),
  indices: new Uint32Array(),
  edges: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
  faceGroups: [],
  edgeGroups: [
    { start: 0, count: 2, id: 0, names: [["a"], ["b"]], near: [] },
    { start: 2, count: 2, id: 1, names: [["a"], ["c"]], near: [] },
  ],
} as unknown as MeshData;

describe("picking into a feature's selection", () => {
  const groupOf = (ref: TopoRef) => groupForRef(mesh, ref, ([, y]) => (y < 0.5 ? 0 : 1));
  const pick = (parameters: Parameters<typeof applyPick>[0], id: number, x = 0.5) =>
    applyPick(parameters, "edgeRefs", edgeRefFromMesh(mesh, id, [x, id, 0])!, groupOf);

  it("adds, then removes the same edge clicked elsewhere along it", () => {
    const one = pick({ edgesPending: true }, 0);
    expect(one.edgeRefs).toHaveLength(1);
    expect(one.edgesPending).toBe(false);
    const two = pick(one, 1);
    expect(two.edgeRefs).toHaveLength(2);
    expect(pick(two, 0, 0.9).edgeRefs).toEqual([two.edgeRefs![1]]);
  });

  it("carries an older document's picks over, and lets them be removed", () => {
    const legacy = { edgePoints: [[0.2, 1, 0] as [number, number, number]] };
    expect(slotRefs(legacy, "edgeRefs")).toHaveLength(1);
    const added = pick(legacy, 0);
    expect(added.edgeRefs).toHaveLength(2);
    expect(added).toHaveProperty("edgePoints", undefined);
    expect(pick(legacy, 1).edgeRefs).toEqual([]);
  });

  it("clears both forms", () => {
    expect(clearSlot("edgeRefs")).toEqual({ edgeRefs: [], edgePoints: undefined });
    expect(clearSlot("axisRef")).toEqual({ axisRef: undefined });
  });
});
