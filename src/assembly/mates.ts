import { Quaternion, Vector3 } from "three";

import { nearestEdgeGroupId } from "@/components/viewport/model/edgePicking";
import type { MeshData } from "@/kernel/rebuild";
import { groupForRef } from "@/topology/meshRefs";
import type { TopoRef } from "@/topology/topoRef";
import type { AssemblyComponent, AssemblyData, AssemblyMate, ComponentTransform, MateEnd, MateKind } from "@/types/document";

import {
  brokenMates,
  remainingFreedom,
  solveMates,
  type MateGeometry,
  type SolverBody,
  type SolverMate,
} from "./mateSolver";

/** Between the document's mates, which name faces and edges, and the solver, which wants
 * points and directions. */

/** Loaded mesh of a component, or null/undefined while it has none. */
export type MeshOf = (componentId: string) => MeshData | null | undefined;

const resolved = new WeakMap<TopoRef, { mesh: MeshData; geometry: MateGeometry | null }>();

/** The face or edge a reference means on `mesh`, or null when it is gone or has no direction
 * a mate could use. Remembered per reference: a drag asks for the same ones every frame. */
export function mateGeometry(mesh: MeshData, ref: TopoRef): MateGeometry | null {
  const known = resolved.get(ref);
  if (known?.mesh === mesh) return known.geometry;

  const id = groupForRef(mesh, ref, (point) => nearestEdgeGroupId(mesh, point));
  const group = (ref.kind === "face" ? mesh.faceGroups : mesh.edgeGroups).find((candidate) => candidate.id === id);
  let geometry: MateGeometry | null = null;
  if (group?.axis) {
    const shape = group.type === "PLANE" ? "plane" : "line";
    const direction = new Vector3(...group.axis.direction).normalize();
    // Which way an axis points is the kernel's whim; keep the way it pointed when picked.
    if (shape === "line" && ref.direction && direction.dot(new Vector3(...ref.direction)) < 0) direction.negate();
    geometry = { shape, point: new Vector3(...group.axis.point), direction };
  }
  resolved.set(ref, { mesh, geometry });
  return geometry;
}

const centres = new WeakMap<MeshData, Vector3>();

function centreOf(mesh: MeshData): Vector3 {
  let centre = centres.get(mesh);
  if (!centre) {
    const low = new Vector3(Infinity, Infinity, Infinity);
    const high = new Vector3(-Infinity, -Infinity, -Infinity);
    const vertex = new Vector3();
    for (let i = 0; i + 2 < mesh.positions.length; i += 3) {
      vertex.fromArray(mesh.positions, i);
      low.min(vertex);
      high.max(vertex);
    }
    centre = mesh.positions.length > 0 ? low.add(high).multiplyScalar(0.5) : new Vector3();
    centres.set(mesh, centre);
  }
  return centre;
}

export type MateStatus = "ok" | "inactive" | "lost" | "broken";

interface Model {
  bodies: SolverBody[];
  mates: SolverMate[];
  /** Mates that take no part: switched off, not loaded yet, or missing their face or edge. */
  skipped: Map<string, MateStatus>;
}

function modelOf({ components, mates = [] }: AssemblyData, meshOf: MeshOf): Model {
  const bodies = new Map<string, SolverBody>();
  for (const { id, transform, grounded, suppressed } of components) {
    const mesh = suppressed ? null : meshOf(id);
    if (mesh) bodies.set(id, { id, transform, fixed: grounded, centre: centreOf(mesh) });
  }

  const model: Model = { bodies: [...bodies.values()], mates: [], skipped: new Map() };
  for (const mate of mates) {
    const [a, b] = mate.ends;
    if (mate.suppressed || !bodies.has(a.componentId) || !bodies.has(b.componentId)) {
      model.skipped.set(mate.id, "inactive");
      continue;
    }
    const base = { id: mate.id, a: a.componentId, b: b.componentId };
    if (mate.kind === "lock") {
      if (mate.offset) model.mates.push({ ...base, kind: "lock", offset: mate.offset });
      continue;
    }
    const geometryA = a.ref && mateGeometry(meshOf(a.componentId)!, a.ref);
    const geometryB = b.ref && mateGeometry(meshOf(b.componentId)!, b.ref);
    if (!geometryA || !geometryB) {
      model.skipped.set(mate.id, "lost");
      continue;
    }
    model.mates.push({ ...base, kind: mate.kind, geometryA, geometryB, aligned: mate.aligned, value: mate.value ?? 0 });
  }
  return model;
}

/** Solves the whole assembly — see `solveMates` for `movers` and `mode`. */
export function solveAssembly(
  assembly: AssemblyData,
  meshOf: MeshOf,
  movers: readonly string[] = [],
  mode: "place" | "drag" = "place",
) {
  const { bodies, mates } = modelOf(assembly, meshOf);
  return solveMates(bodies, mates, movers, mode);
}

export interface AssemblyAnalysis {
  status: Map<string, MateStatus>;
  /** Component id → ways it can still move; only for loaded components. */
  freedom: Map<string, number>;
}

export function analyseAssembly(assembly: AssemblyData, meshOf: MeshOf): AssemblyAnalysis {
  const { bodies, mates, skipped } = modelOf(assembly, meshOf);
  const broken = new Set(brokenMates(bodies, mates));
  const status = new Map(skipped);
  for (const { id } of mates) status.set(id, broken.has(id) ? "broken" : "ok");
  return { status, freedom: remainingFreedom(bodies, mates) };
}

const turnOf = (transform: ComponentTransform) => new Quaternion(...transform.quaternion).normalize();

function toWorld({ shape, point, direction }: MateGeometry, transform: ComponentTransform): MateGeometry {
  const turn = turnOf(transform);
  return {
    shape,
    point: point.clone().applyQuaternion(turn).add(new Vector3(...transform.position)),
    direction: direction.clone().applyQuaternion(turn),
  };
}

/**
 * What a new mate holds before anyone edits it: the nearer of the two ways round, and for a
 * distance or an angle the value the components have now, so that nothing jumps.
 */
export function initialMate(
  kind: Exclude<MateKind, "lock">,
  a: { geometry: MateGeometry; transform: ComponentTransform },
  b: { geometry: MateGeometry; transform: ComponentTransform },
): Pick<AssemblyMate, "aligned" | "value"> {
  const [first, second] = [toWorld(a.geometry, a.transform), toWorld(b.geometry, b.transform)];
  const along = first.direction.dot(second.direction);
  const planes = first.shape === "plane" && second.shape === "plane";

  if (kind === "angle") {
    const between = (Math.acos(Math.min(1, Math.max(-1, along))) * 180) / Math.PI;
    return { aligned: true, value: first.shape === second.shape ? between : 90 - between };
  }
  // Square to each other: faces are made to touch, axes to point the same way.
  const aligned = Math.abs(along) < 1e-6 ? !planes : along > 0;
  if (kind !== "distance") return { aligned };

  const across = second.point.clone().sub(first.point);
  if (first.shape === "plane") return { aligned, value: across.dot(first.direction) };
  if (second.shape === "plane") return { aligned, value: -across.dot(second.direction) };
  return { aligned, value: across.addScaledVector(first.direction, -across.dot(first.direction)).length() };
}

/** Where `b` sits in `a`'s coordinates. */
export function relativeTransform(a: ComponentTransform, b: ComponentTransform): ComponentTransform {
  const back = turnOf(a).invert();
  const position = new Vector3(...b.position).sub(new Vector3(...a.position)).applyQuaternion(back);
  const turn = back.multiply(turnOf(b));
  return { position: position.toArray(), quaternion: [turn.x, turn.y, turn.z, turn.w] };
}

/** Whether a mate of this kind can join two such pieces of geometry. */
export const kindAccepts = (kind: MateKind, geometry: MateGeometry): boolean =>
  kind !== "concentric" || geometry.shape === "line";

/** The component that should give way to a mate: the one fewer other mates hold, and of two
 * equals the one picked first. Null when neither can move. */
export function preferredMover(
  components: readonly AssemblyComponent[],
  mates: readonly AssemblyMate[],
  ends: readonly [MateEnd, MateEnd],
  except?: string,
): string | null {
  const heldBy = (id: string) =>
    mates.filter((mate) => mate.id !== except && !mate.suppressed && mate.ends.some((end) => end.componentId === id)).length;
  const [first, second] = ends
    .map((end) => end.componentId)
    .filter((id) => components.some((component) => component.id === id && !component.grounded))
    .sort((x, y) => heldBy(x) - heldBy(y));
  return first ?? second ?? null;
}
