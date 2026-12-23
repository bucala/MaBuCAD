import { cast, GCWithScope, getOC, isShape3D, makeVertex, measureDistanceBetween } from "replicad";
import type { AnyShape, Edge, Face } from "replicad";
import { Vector3 } from "three";

import { matchTopoRef, type TopoRef } from "@/topology/topoRef";

import type { Solid } from "./rebuild";
import { contentHash, type BooleanOperation } from "./rebuildCache";

/**
 * Names for the faces of a solid, carried through every operation that reshapes it.
 *
 * replicad's own `fuse`/`cut`/`fillet`/… return only the finished shape. OpenCASCADE's
 * builders also know which face of the result each original face became (`Modified`) or
 * produced (`Generated`), so the operations here run the same builders with the same
 * settings and read that history before letting go of them.
 *
 * Names live beside the solids in a WeakMap, one list per face in `solid.faces` order.
 */
const namesOfSolid = new WeakMap<Solid, readonly (readonly string[])[]>();

type OcShape = Parameters<typeof cast>[0];
interface OcShapeList {
  Size(): number;
  First_1(): OcShape;
  RemoveFirst(): void;
  delete(): void;
}
/** The history every OpenCASCADE builder used here offers. */
interface History {
  Modified(shape: OcShape): unknown;
  Generated(shape: OcShape): unknown;
}

const HASH_MAX = 2147483647;
const hashOf = (shape: OcShape): number => (shape as unknown as { HashCode: (max: number) => number }).HashCode(HASH_MAX);
const facesOf = (solid: Solid): Face[] => (solid as unknown as { faces: Face[] }).faces;
const edgesOf = (solid: Solid): Edge[] => (solid as unknown as { edges: Edge[] }).edges;
const wrappedOf = (solid: Solid): OcShape => (solid as unknown as { wrapped: OcShape }).wrapped;

export function faceNames(solid: Solid): readonly (readonly string[])[] {
  return namesOfSolid.get(solid) ?? facesOf(solid).map(() => []);
}

/** Names a freshly built solid's faces; `nameOf` sees each face with its index. */
export function nameFaces(solid: Solid, nameOf: (face: Face, index: number) => string): Solid {
  namesOfSolid.set(
    solid,
    facesOf(solid).map((face, index) => [nameOf(face, index)]),
  );
  return solid;
}

/** Copies names onto a transformed copy of `source`, whose faces keep their order. */
export function nameCopy(copy: Solid, source: Solid, rename: (name: string) => string): Solid {
  namesOfSolid.set(
    copy,
    faceNames(source).map((names) => names.map(rename)),
  );
  return copy;
}

function drain(list: unknown): number[] {
  const shapes = list as OcShapeList;
  const hashes: number[] = [];
  for (let left = shapes.Size(); left > 0; left -= 1) {
    hashes.push(hashOf(shapes.First_1()));
    shapes.RemoveFirst();
  }
  shapes.delete();
  return hashes;
}

/** Collects the names of a result's faces from the solids it was made of. */
class NameCarrier {
  private readonly indexByHash: Map<number, number>;
  private readonly names: string[][];

  constructor(private readonly result: Solid) {
    const faces = facesOf(result);
    this.indexByHash = new Map(faces.map((face, index) => [hashOf(face.wrapped), index]));
    this.names = faces.map(() => []);
  }

  add(hash: number, names: readonly string[]): void {
    const index = this.indexByHash.get(hash);
    if (index === undefined) return;
    const own = this.names[index]!;
    for (const name of names) if (!own.includes(name)) own.push(name);
  }

  /** Every face of `source` that survived, whole or reshaped. */
  carry(source: Solid, history: History, reshaped: (face: OcShape) => unknown = (face) => history.Modified(face)): this {
    const names = faceNames(source);
    facesOf(source).forEach((face, index) => {
      this.add(hashOf(face.wrapped), names[index]!);
      for (const hash of drain(reshaped(face.wrapped))) this.add(hash, names[index]!);
    });
    return this;
  }

  /** Stores the names, falling back to `other` for faces with no recorded origin. */
  finish(other: string): Solid {
    namesOfSolid.set(
      this.result,
      this.names.map((names) => (names.length > 0 ? names : [other])),
    );
    return this.result;
  }
}

function solidFrom(shape: OcShape, verb: string): Solid {
  const result = cast(shape);
  if (!isShape3D(result)) throw new Error(`Could not ${verb} as a 3d shape`);
  return result as unknown as Solid;
}

/** Combines two solids; neither operand is consumed. */
export function combine(base: Solid, tool: Solid, operation: BooleanOperation): Solid {
  const oc = getOC();
  const r = GCWithScope();
  const progress = r(new oc.Message_ProgressRange_1());
  const Builder =
    operation === "join"
      ? oc.BRepAlgoAPI_Fuse_3
      : operation === "cut"
        ? oc.BRepAlgoAPI_Cut_3
        : oc.BRepAlgoAPI_Common_3;
  const builder = r(new Builder(wrappedOf(base) as never, wrappedOf(tool) as never, progress));
  builder.Build(progress);
  builder.SimplifyResult(true, true, 1e-3);
  const result = solidFrom(builder.Shape(), operation === "join" ? "fuse" : operation);
  return new NameCarrier(result)
    .carry(base, builder)
    .carry(tool, builder)
    .finish("unnamed");
}

/** A short, stable stand-in for "the edge between these faces". */
function edgeKey(solid: Solid, edge: Edge): string {
  const sides = topologyOf(solid).edgeByHash.get(hashOf(edge.wrapped))?.faces ?? [];
  const names = faceNames(solid);
  return contentHash(
    sides
      .map((face) => names[face]![0] ?? "")
      .sort()
      .join("&"),
  ).slice(0, 8);
}

/** Rounds or bevels `edges` (every edge when undefined). */
export function blendEdges(
  solid: Solid,
  kind: "fillet" | "chamfer",
  size: number,
  edges: readonly Edge[] | undefined,
  featureId: string,
): Solid {
  const oc = getOC();
  const r = GCWithScope();
  const builder =
    kind === "fillet"
      ? r(new oc.BRepFilletAPI_MakeFillet(wrappedOf(solid) as never, oc.ChFi3d_FilletShape.ChFi3d_Rational as never))
      : r(new oc.BRepFilletAPI_MakeChamfer(wrappedOf(solid) as never));
  for (const edge of edges ?? edgesOf(solid)) builder.Add_2(size, edge.wrapped as never);
  const result = solidFrom(builder.Shape(), kind);

  const carrier = new NameCarrier(result).carry(solid, builder);
  // A blend runs on along tangent edges, so ask every edge, not only the picked ones.
  for (const edge of edgesOf(solid)) {
    const made = drain(builder.Generated(edge.wrapped as never));
    if (made.length === 0) continue;
    const name = `${featureId}:blend:${edgeKey(solid, edge)}`;
    for (const hash of made) carrier.add(hash, [name]);
  }
  return carrier.finish(`${featureId}:corner`);
}

/** Hollows a solid, leaving `open` faces open. */
export function shellSolid(solid: Solid, thickness: number, open: readonly Face[], featureId: string): Solid {
  const oc = getOC();
  const r = GCWithScope();
  const removed = r(new oc.TopTools_ListOfShape_1());
  for (const face of open) removed.Append_1(face.wrapped);
  const builder = r(new oc.BRepOffsetAPI_MakeThickSolid());
  builder.MakeThickSolidByJoin(
    wrappedOf(solid) as never,
    removed,
    -thickness,
    1e-3,
    oc.BRepOffset_Mode.BRepOffset_Skin as never,
    false,
    false,
    oc.GeomAbs_JoinType.GeomAbs_Arc as never,
    false,
    r(new oc.Message_ProgressRange_1()),
  );
  const result = solidFrom(builder.Shape(), "shell");

  const carrier = new NameCarrier(result).carry(solid, builder);
  const names = faceNames(solid);
  facesOf(solid).forEach((face, index) => {
    const inner = names[index]!.map((name) => `${featureId}:in:${name}`);
    for (const hash of drain(builder.Generated(face.wrapped))) carrier.add(hash, inner);
  });
  return carrier.finish(`${featureId}:inner`);
}

/** Tilts `faces` by `angle` degrees about where they meet the neutral plane. */
export function draftFaces(
  solid: Solid,
  angle: number,
  faces: readonly Face[],
  neutral: { point: Vector3; direction: Vector3 },
  featureId: string,
): Solid {
  const oc = getOC();
  const r = GCWithScope();
  const { point, direction } = neutral;
  const pull = r(new oc.gp_Dir_4(direction.x, direction.y, direction.z));
  const plane = r(new oc.gp_Pln_3(r(new oc.gp_Pnt_3(point.x, point.y, point.z)), pull));
  const builder = r(new oc.BRepOffsetAPI_DraftAngle_2(wrappedOf(solid) as never));
  for (const face of faces) {
    builder.Add(face.wrapped as never, pull, (angle * Math.PI) / 180, plane, false);
    if (!builder.AddDone()) throw new Error("A selected face can't be drafted from this neutral plane");
  }
  builder.Build(r(new oc.Message_ProgressRange_1()));
  const result = solidFrom(builder.ModifiedShape(wrappedOf(solid) as never), "draft");
  return new NameCarrier(result)
    .carry(solid, builder)
    .carry(solid, builder, (face) => builder.Generated(face as never))
    .finish(`${featureId}:drafted`);
}

// ---------------------------------------------------------------------------------------
// Naming what a sketch sweeps out
// ---------------------------------------------------------------------------------------

/** One sketch entity of a profile, as a world-space polyline that follows it. */
export interface ProfileEdge {
  id: string;
  points: Vector3[];
}

function distanceToPolyline(point: Vector3, line: readonly Vector3[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i += 1) {
    const along = line[i + 1]!.clone().sub(line[i]!);
    const lengthSq = along.lengthSq();
    const t = lengthSq > 0 ? Math.min(1, Math.max(0, point.clone().sub(line[i]!).dot(along) / lengthSq)) : 0;
    best = Math.min(best, along.multiplyScalar(t).add(line[i]!).distanceTo(point));
  }
  return best;
}

function closestEdge(profile: readonly ProfileEdge[], distance: (edge: ProfileEdge) => number): string {
  let best = "";
  let bestDistance = Infinity;
  for (const edge of profile) {
    const candidate = distance(edge);
    if (candidate < bestDistance) {
      bestDistance = candidate;
      best = edge.id;
    }
  }
  return best;
}

const sampleEdge = (edge: Edge, steps: number): Vector3[] =>
  Array.from({ length: steps + 1 }, (_, step) => {
    const point = edge.pointAt(step / steps);
    return new Vector3(point.x, point.y, point.z);
  });

/**
 * Names an extruded, swept or lofted solid: `start` for the face on `base`, `side:<entity>`
 * for the face each profile entity swept, `end` for the far face.
 */
export function nameSwept(
  solid: Solid,
  prefix: string,
  base: { origin: Vector3; normal: Vector3 },
  profile: readonly ProfileEdge[],
): Solid {
  const onBase = (point: Vector3) => Math.abs(point.clone().sub(base.origin).dot(base.normal)) < 1e-5;
  return nameFaces(solid, (face) => {
    const boundary = face.edges.map((edge) => sampleEdge(edge, 4));
    const touching = boundary.filter((points) => points.every(onBase));
    if (touching.length === 0) return `${prefix}:end`;
    if (touching.length === boundary.length) return `${prefix}:start`;
    const middle = touching[0]![2]!;
    return `${prefix}:side:${closestEdge(profile, (edge) => distanceToPolyline(middle, edge.points))}`;
  });
}

/** The revolved counterpart of `nameSwept`: `start`/`end` exist only on a partial turn. */
export function nameRevolved(
  solid: Solid,
  prefix: string,
  axis: { origin: Vector3; direction: Vector3 },
  profile: readonly ProfileEdge[],
): Solid {
  const direction = axis.direction.clone().normalize();
  const split = (point: Vector3) => {
    const offset = point.clone().sub(axis.origin);
    const along = offset.dot(direction);
    return { along, out: offset.addScaledVector(direction, -along) };
  };
  // Turning about the axis changes neither height nor radius, so compare in those two.
  const flat = (point: Vector3) => {
    const { along, out } = split(point);
    return new Vector3(along, out.length(), 0);
  };
  const flatProfile = profile.map((edge) => ({ id: edge.id, points: edge.points.map(flat) }));
  const farthest = (points: Vector3[]) =>
    points.map((point) => split(point).out).reduce((a, b) => (b.lengthSq() > a.lengthSq() ? b : a));
  const startSide = farthest(profile.flatMap((edge) => edge.points)).normalize();

  return nameFaces(solid, (face) => {
    const samples = face.edges.flatMap((edge) => sampleEdge(edge, 4));
    if (face.geomType === "PLANE") {
      const normal = face.normalAt();
      if (Math.abs(new Vector3(normal.x, normal.y, normal.z).dot(direction)) < 1e-6) {
        return `${prefix}:${farthest(samples).normalize().dot(startSide) > 1 - 1e-9 ? "start" : "end"}`;
      }
    }
    const flatSamples = samples.map(flat);
    // A face touches its neighbours' profile entities at its rim, but only its own all over.
    return `${prefix}:side:${closestEdge(flatProfile, (edge) =>
      Math.max(...flatSamples.map((sample) => distanceToPolyline(sample, edge.points))),
    )}`;
  });
}

// ---------------------------------------------------------------------------------------
// Finding what a reference means
// ---------------------------------------------------------------------------------------

interface EdgeTopology {
  edge: Edge;
  /** Indices of the faces meeting at it (one for the seam of a cylinder). */
  faces: number[];
  /** Indices of the faces that only touch its end points. */
  ends: number[];
}

interface Topology {
  faces: Face[];
  /** Indices of each face's neighbours. */
  neighbours: number[][];
  edgeByHash: Map<number, EdgeTopology>;
}

const topologies = new WeakMap<Solid, Topology>();

/** Which faces and edges of a solid meet. */
export function topologyOf(solid: Solid): Topology {
  const known = topologies.get(solid);
  if (known) return known;

  const faces = facesOf(solid);
  const edgeByHash = new Map<number, EdgeTopology>();
  const facesAtVertex = new Map<number, Set<number>>();
  const verticesOfEdge = new Map<number, number[]>();
  faces.forEach((face, index) => {
    for (const edge of face.edges) {
      const hash = hashOf(edge.wrapped);
      const entry = edgeByHash.get(hash);
      if (entry) {
        if (!entry.faces.includes(index)) entry.faces.push(index);
      } else {
        edgeByHash.set(hash, { edge, faces: [index], ends: [] });
        const vertices = (edge as unknown as { _iterTopo: (kind: string) => Iterable<OcShape> })._iterTopo("vertex");
        verticesOfEdge.set(hash, Array.from(vertices, hashOf));
      }
      for (const vertex of verticesOfEdge.get(hash)!) {
        const touching = facesAtVertex.get(vertex);
        if (touching) touching.add(index);
        else facesAtVertex.set(vertex, new Set([index]));
      }
    }
  });

  const neighbours = faces.map(() => new Set<number>());
  for (const [hash, entry] of edgeByHash) {
    const ends = new Set(verticesOfEdge.get(hash)!.flatMap((vertex) => [...facesAtVertex.get(vertex)!]));
    entry.ends = [...ends].filter((face) => !entry.faces.includes(face));
    for (const a of entry.faces) for (const b of entry.faces) if (a !== b) neighbours[a]!.add(b);
  }

  const topology = { faces, neighbours: neighbours.map((set) => [...set]), edgeByHash };
  topologies.set(solid, topology);
  return topology;
}

/** What a face or edge is called, in the form a `TopoRef` stores. */
export interface TopoLabel {
  names: string[][];
  near: string[];
}

const firstNames = (names: readonly (readonly string[])[], indices: readonly number[]): string[] =>
  indices.flatMap((index) => names[index]!.slice(0, 2));

export function faceLabel(solid: Solid, index: number): TopoLabel {
  const names = faceNames(solid);
  return { names: [[...names[index]!]], near: firstNames(names, topologyOf(solid).neighbours[index]!) };
}

function edgeLabelOf(solid: Solid, entry: EdgeTopology): TopoLabel {
  const names = faceNames(solid);
  return { names: entry.faces.map((face) => [...names[face]!]), near: firstNames(names, entry.ends) };
}

export function edgeLabel(solid: Solid, edgeHash: number): TopoLabel | null {
  const entry = topologyOf(solid).edgeByHash.get(edgeHash);
  return entry ? edgeLabelOf(solid, entry) : null;
}

/** The face a named reference means on this body, or null when it is gone. */
export function resolveFace(solid: Solid, ref: TopoRef): Face | null {
  const { faces } = topologyOf(solid);
  const vertex = makeVertex(ref.point);
  const found = matchTopoRef(
    ref,
    faces.map((face, index) => ({
      ...faceLabel(solid, index),
      distance: () => measureDistanceBetween(vertex as unknown as AnyShape, face as unknown as AnyShape),
    })),
  );
  return faces[found] ?? null;
}

/** The edge a named reference means on this body, or null when it is gone. */
export function resolveEdge(solid: Solid, ref: TopoRef): Edge | null {
  const entries = [...topologyOf(solid).edgeByHash.values()];
  const point = new Vector3(...ref.point);
  const found = matchTopoRef(
    ref,
    entries.map((entry) => ({
      ...edgeLabelOf(solid, entry),
      distance: () => distanceToPolyline(point, sampleEdge(entry.edge, 32)),
    })),
  );
  return entries[found]?.edge ?? null;
}

// ---------------------------------------------------------------------------------------
// Directions and axes
// ---------------------------------------------------------------------------------------

export interface AxisLine {
  point: [number, number, number];
  direction: [number, number, number];
}

interface OcAxis {
  Location(): { X(): number; Y(): number; Z(): number };
  Direction(): { X(): number; Y(): number; Z(): number };
}

function axisLine(axis: OcAxis): AxisLine {
  const at = axis.Location();
  const along = axis.Direction();
  return { point: [at.X(), at.Y(), at.Z()], direction: [along.X(), along.Y(), along.Z()] };
}

/** A flat face's normal, or a round face's axis; null for a face that has neither. */
export function faceAxis(face: Face): AxisLine | null {
  if (face.geomType === "PLANE") {
    const { center } = face;
    const normal = face.normalAt();
    return { point: [center.x, center.y, center.z], direction: [normal.x, normal.y, normal.z] };
  }
  // The bundled kernel exposes no cone type, but a cone's rims are circles about its axis.
  if (face.geomType === "CONE") {
    const rim = face.edges.find((edge) => edge.geomType === "CIRCLE");
    return rim ? edgeAxis(rim) : null;
  }
  if (face.geomType !== "CYLINDRE") return null;
  const oc = getOC();
  const r = GCWithScope();
  const surface = r(new oc.BRepAdaptor_Surface_2(face.wrapped as never, true));
  return axisLine(r(surface.Cylinder()).Axis() as unknown as OcAxis);
}

/** A straight edge's line, or a circular edge's axis; null for any other curve. */
export function edgeAxis(edge: Edge): AxisLine | null {
  if (edge.geomType === "LINE") {
    const [start, end] = sampleEdge(edge, 1) as [Vector3, Vector3];
    const direction = end.sub(start);
    return direction.lengthSq() > 0
      ? { point: start.toArray(), direction: direction.normalize().toArray() }
      : null;
  }
  if (edge.geomType !== "CIRCLE") return null;
  const oc = getOC();
  const r = GCWithScope();
  const curve = r(new oc.BRepAdaptor_Curve_2(edge.wrapped as never));
  return axisLine(r(curve.Circle()).Axis() as unknown as OcAxis);
}
