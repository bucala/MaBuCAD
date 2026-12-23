import type { EdgeGroup, FaceGroup, MeshData } from "@/kernel/rebuild";
import { pointOnPlanarFace } from "@/sketch/facePlane";
import type { FeatureKind, FeatureParameters } from "@/types/document";

import { isNamed, makeTopoRef, matchTopoRef, pickedEdgeRefs, type TopoRef } from "./topoRef";

type Point = [number, number, number];

/** Which of a feature's parameters a viewport pick fills. */
export type PickSlot = "edgeRefs" | "faceRefs" | "upToFace" | "neutralFace" | "axisRef";

/** Slots holding a list; a pick toggles its entry instead of replacing the only one. */
export const isMultiPick = (slot: PickSlot): slot is "edgeRefs" | "faceRefs" =>
  slot === "edgeRefs" || slot === "faceRefs";

const isFlat = (group: FaceGroup) => group.type === "PLANE";

/** Whether a face can fill a slot. */
export function acceptsFace(kind: FeatureKind, slot: PickSlot, group: FaceGroup): boolean {
  switch (slot) {
    case "edgeRefs":
      return false;
    case "faceRefs":
      return true;
    case "upToFace":
    case "neutralFace":
      return isFlat(group);
    case "axisRef":
      // A bolt circle turns about a round face's axis, a mirror needs a flat face, and a
      // row runs along either a flat face's normal or a round face's axis.
      return kind === "mirror" ? isFlat(group) : kind === "circular-pattern" ? !isFlat(group) && !!group.axis : !!group.axis;
  }
}

/** Whether an edge can fill a slot. */
export function acceptsEdge(kind: FeatureKind, slot: PickSlot, group: EdgeGroup): boolean {
  if (slot === "edgeRefs") return true;
  return slot === "axisRef" && kind !== "mirror" && !!group.axis;
}

/** Whether a slot takes edges at all, so the viewport knows to test for them. */
export const takesEdges = (kind: FeatureKind, slot: PickSlot): boolean =>
  slot === "edgeRefs" || (slot === "axisRef" && kind !== "mirror");

export function faceRefFromMesh(mesh: MeshData, id: number, at?: Point): TopoRef | null {
  const group = mesh.faceGroups.find((candidate) => candidate.id === id);
  if (!group?.names) return null;
  // Prefer a spot well inside the face; a curved one has no such helper, so use the click.
  const flat = isFlat(group) ? pointOnPlanarFace(mesh, id) : null;
  const point = flat?.point ?? at ?? vertexOf(mesh, group);
  return makeTopoRef("face", point, group.names, group.near ?? [], flat?.normal ?? group.axis?.direction);
}

function vertexOf(mesh: MeshData, group: FaceGroup): Point {
  const vertex = mesh.indices[group.start]! * 3;
  return [mesh.positions[vertex]!, mesh.positions[vertex + 1]!, mesh.positions[vertex + 2]!];
}

export function edgeRefFromMesh(mesh: MeshData, id: number, at?: Point): TopoRef | null {
  const group = mesh.edgeGroups.find((candidate) => candidate.id === id);
  if (!group?.names) return null;
  const middle = (group.start + Math.floor(group.count / 2)) * 3;
  const point: Point = at ?? [mesh.edges[middle]!, mesh.edges[middle + 1]!, mesh.edges[middle + 2]!];
  return makeTopoRef("edge", point, group.names, group.near ?? [], group.axis?.direction);
}

/** Squared distance from a point to the nearest of a run of vertices — enough to choose
 * between the pieces of one split face or edge. */
function nearestVertexSq(positions: ArrayLike<number>, vertices: Iterable<number>, [x, y, z]: Point): number {
  let best = Infinity;
  for (const vertex of vertices) {
    const dx = positions[vertex * 3]! - x;
    const dy = positions[vertex * 3 + 1]! - y;
    const dz = positions[vertex * 3 + 2]! - z;
    best = Math.min(best, dx * dx + dy * dy + dz * dz);
  }
  return best;
}

/** The id of the face or edge group a stored pick means on this mesh, or null when it is
 * gone. `nearestEdge` serves picks from before names existed. */
export function groupForRef(
  mesh: MeshData,
  ref: TopoRef,
  nearestEdge: (point: Point) => number | null,
): number | null {
  if (!isNamed(ref)) return ref.kind === "edge" ? nearestEdge(ref.point) : null;
  const groups = ref.kind === "face" ? mesh.faceGroups : mesh.edgeGroups;
  const found = matchTopoRef(
    ref,
    groups.map((group) => ({
      names: group.names ?? [],
      near: group.near ?? [],
      distance: () =>
        ref.kind === "face"
          ? nearestVertexSq(mesh.positions, mesh.indices.subarray(group.start, group.start + group.count), ref.point)
          : nearestVertexSq(
              mesh.edges,
              Array.from({ length: group.count }, (_, i) => group.start + i),
              ref.point,
            ),
    })),
  );
  return groups[found]?.id ?? null;
}

/** Everything a slot currently holds. */
export function slotRefs(parameters: FeatureParameters, slot: PickSlot): TopoRef[] {
  if (slot === "edgeRefs") return pickedEdgeRefs(parameters);
  if (slot === "faceRefs") return parameters.faceRefs ?? [];
  const single = parameters[slot];
  return single && "names" in single ? [single] : [];
}

/** The parameter change that empties a slot. */
export const clearSlot = (slot: PickSlot): FeatureParameters =>
  slot === "edgeRefs" ? { edgeRefs: [], edgePoints: undefined } : { [slot]: isMultiPick(slot) ? [] : undefined };

/** The parameter change a pick makes: lists toggle the entry, single slots are replaced. */
export function applyPick(
  parameters: FeatureParameters,
  slot: PickSlot,
  picked: TopoRef,
  groupOf: (ref: TopoRef) => number | null,
): FeatureParameters {
  if (!isMultiPick(slot)) return { [slot]: picked };
  const current = slotRefs(parameters, slot);
  const id = groupOf(picked);
  const kept = current.filter((ref) => groupOf(ref) !== id);
  const next = kept.length < current.length ? kept : [...current, picked];
  if (slot === "faceRefs") return { faceRefs: next };
  // The first pick ends the "nothing picked yet" pass-through for good.
  return { edgeRefs: next, edgePoints: undefined, ...(parameters.edgesPending ? { edgesPending: false } : {}) };
}
