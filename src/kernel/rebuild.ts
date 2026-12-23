import {
  deserializeShape,
  draw,
  drawCircle,
  drawPointsInterpolation,
  drawRectangle,
  EdgeFinder,
  genericSweep,
  makeVertex,
  measureDistanceBetween,
  measureVolume,
  Plane,
  Vector,
} from "replicad";
import type { AnyShape, Drawing, Edge, Face } from "replicad";
import { Vector3 } from "three";

import { frameOnFace } from "@/sketch/facePlane";
import { planeFrame, sketchToWorld, type PlaneFeature } from "@/sketch/planeBasis";
import { pointById } from "@/sketch/sketchModel";
import type { LineEntity, PointEntity, Sketch, SplineEntity } from "@/sketch/types";
import { isNamed, pickedEdgeRefs, type TopoRef } from "@/topology/topoRef";
import type { EndCondition, Feature, FeatureParameters } from "@/types/document";

import { getImportedShape } from "./importedShapes";
import { initKernel } from "./occ";
import { profileRegionGroups, regionEdges, type CircleLoop, type Loop, type ProfileRegions } from "./profile";
import {
  MAX_CHECKPOINTS,
  longestReusablePrefix,
  planCheckpointEviction,
  prefixKeys,
  type BooleanOperation,
  type RebuildCheckpoint,
  type StoredFrame,
} from "./rebuildCache";
import {
  blendEdges,
  combine,
  draftFaces,
  edgeAxis,
  edgeLabel,
  faceAxis,
  faceLabel,
  nameCopy,
  nameFaces,
  nameRevolved,
  nameSwept,
  resolveEdge,
  resolveFace,
  shellSolid,
  topologyOf,
  type AxisLine,
  type ProfileEdge,
} from "./topology";

/**
 * One kernel Face's triangle range within `MeshData.indices`, in index-buffer units (i.e.
 * both are already ×3 from a triangle count — `indices.slice(start, start + count)` is
 * exactly this face's own triangles). `id` is a small sequential number assigned in
 * `shape.faces` order during this rebuild — stable for the lifetime of one mesh, but not
 * across rebuilds (a parameter tweak can add, remove or reorder faces), which is why
 * consumers (`SolidModel.tsx`) key any selection off the mesh reference too, not just the
 * id alone.
 */
export interface FaceGroup {
  start: number;
  count: number;
  id: number;
  /** replicad's surface type, e.g. "PLANE" or "CYLINDRE". */
  type?: string;
  /** What a `TopoRef` to this face stores — see `topology/topoRef.ts`. */
  names?: string[][];
  near?: string[];
  /** A flat face's outward normal, or a round face's axis. */
  axis?: AxisLine;
}

/** One kernel Edge's own slice of `MeshData.edges`, in vertex-pair units (i.e.
 * `edges.subarray(start * 3, (start + count) * 3)` is exactly this edge's own line-segment
 * positions) — the edge counterpart of `FaceGroup`, letting a Fillet/Chamfer's picked-edge
 * highlight draw the actual clicked edge's own curve instead of a marker dropped at the
 * click point (see `SolidModel.tsx`'s `pickedEdgeHighlights`). */
export interface EdgeGroup {
  start: number;
  count: number;
  id: number;
  /** replicad's curve type, e.g. "LINE" or "CIRCLE". */
  type?: string;
  names?: string[][];
  near?: string[];
  /** A straight edge's line, or a circular edge's axis. */
  axis?: AxisLine;
}

/** Triangulated result handed to three.js, already in world space (every feature is built
 * through its own sketch plane's real placement — see `replicadPlaneFor`). */
export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** Flattened line segment pairs for the edge overlay. */
  edges: Float32Array;
  /**
   * Per-face triangle ranges, straight from replicad's own `Shape.mesh()` — it already
   * triangulates face by face and reports exactly this (`faceGroups`, keyed by
   * `face.hashCode` upstream); this only re-keys each group by a friendlier sequential
   * index instead of the raw OpenCascade hash. This is the real per-face identity a
   * selection-priority filter needs — see `SolidModel.tsx`'s `handleFaceSelectClick` for
   * how a raycaster hit's `event.faceIndex` (a three.js triangle number, not a kernel
   * concept) is mapped back to one of these groups.
   */
  faceGroups: FaceGroup[];
  /** Per-edge slices of `edges` — see `EdgeGroup`'s own doc comment. */
  edgeGroups: EdgeGroup[];
}

export interface RebuildResult {
  mesh: MeshData | null;
  /** Feature id -> message, for the error badges in the tree. */
  errors: Record<string, string>;
  /** New placement of each reference plane whose face has moved since it was last stored. */
  planeFrames?: Record<string, StoredFrame>;
  /** The solid behind `mesh`, only for a rebuild that isn't kept (`persist` false). It may
   * belong to the kept rebuild's checkpoints, so copy it before holding on to it. */
  solid?: Solid;
}

/** Anything replicad hands back that can be extruded, cut and meshed. */
export type Solid = ReturnType<ReturnType<typeof drawCircle>["sketchOnPlane"]>["extrude"] extends (
  ...args: never[]
) => infer R
  ? R
  : never;

/**
 * The solid produced by the last successful rebuild, kept so export can hand the kernel's
 * own B-Rep to STEP rather than re-deriving it from the triangulated mesh.
 *
 * While this reference holds it, no collector can reclaim the shape (replicad's
 * FinalizationRegistry only deletes a shape once its wrapper is unreachable) — but
 * releasing the previous final is no longer this variable's job: the checkpoint
 * chain below owns every kernel object it has ever recorded, and `planCheckpointEviction`
 * releases the old final exactly when no kept checkpoint still references it (see
 * `rebuildCache.ts`). Assigning here is therefore all that is left to do.
 */
let currentShape: Solid | null = null;

export function getCurrentShape(): Solid | null {
  return currentShape;
}

export function replaceCurrentShape(next: Solid | null): void {
  currentShape = next;
}

/**
 * The prefix cache: one checkpoint per evaluated feature of the history this process last
 * rebuilt, `checkpoints[i]` holding the replay state after feature `i` under that
 * prefix's content key. The next rebuild resumes from the longest matching key prefix
 * instead of replaying features whose outcome is already proven identical — see
 * `rebuildCache.ts` for the design and the aliasing rules that govern release.
 *
 * A single chain serves the active editing session; switching documents (or tabs, which
 * reload the document) changes feature content at index 0, misses every key, and drops
 * the whole chain, which is the correct conservative behaviour for a cache that must
 * never outlive the content it proves.
 */
let checkpoints: RebuildCheckpoint<Solid>[] = [];

/** Where the most recent rebuild resumed from — zero means a full replay. Written every
 * rebuild; read only by the test introspection hook below. */
let lastReplayedFrom = 0;

/** Test-only: drops the prefix cache so a spec can measure a cold replay against a warm
 * one, without releasing the dropped shapes (a spec process is short-lived, and the
 * release path is exercised for real by every rebuild). Never called by the app. */
export function __clearRebuildCacheForTesting(): void {
  checkpoints = [];
}

/** Test-only: how many checkpoints are held and where the last rebuild resumed from, so
 * the correctness spec can assert the cache actually shortened a replay. Never called by
 * the app. */
export function __rebuildCacheDiagnosticsForTesting(): { entries: number; replayedFrom: number } {
  return { entries: checkpoints.length, replayedFrom: lastReplayedFrom };
}

/** Builds a replicad drawing for one closed region of a sketch. */
function drawRegion(region: Loop | CircleLoop): Drawing {
  if ("radius" in region) {
    return drawCircle(region.radius).translate(region.centre.x, region.centre.y);
  }

  // Every segment already draws all the way back to the loop's own start (segments and
  // points are the same length, one edge per vertex), so by the time the last one runs
  // the pen is already there — `close()` only asserts that rather than adding anything.
  let pen = draw().movePointerTo([region.points[0].x, region.points[0].y]);
  for (const segment of region.segments) {
    if (segment.kind === "spline") {
      for (const { c1, c2, to } of segment.spans) {
        pen = pen.cubicBezierCurveTo([to.x, to.y], [c1.x, c1.y], [c2.x, c2.y]);
      }
      continue;
    }
    pen =
      segment.kind === "arc"
        ? pen.threePointsArcTo([segment.to.x, segment.to.y], [segment.mid.x, segment.mid.y])
        : pen.lineTo([segment.to.x, segment.to.y]);
  }
  return pen.close();
}

/**
 * Extrusion distances for an end condition, from the feature's own numbers alone. The
 * conditions that depend on the body ("through-all", "up-to-surface") are resolved by
 * `resolveExtent`; what they get here is only a stand-in.
 *
 * Everything is built on the sketch plane's local XY and extruded along local +Z, then the
 * whole mesh is rotated into place with the same quaternion the sketch is drawn with. That
 * avoids mapping our plane names onto the kernel's own plane conventions, where a mirrored
 * axis would silently flip a part.
 */
export function extrusionRange(
  endCondition: EndCondition,
  depth: number,
  reversed: boolean,
): { distance: number; offset: number } {
  const magnitude = Math.max(Math.abs(depth), 1e-3);
  const sign = reversed ? -1 : 1;

  switch (endCondition) {
    case "mid-plane":
      // Half the depth each side of the sketch plane.
      return { distance: magnitude, offset: -magnitude / 2 };
    case "through-all":
      // Only used when there is no body to go through yet.
      return { distance: magnitude * 100, offset: (-magnitude * 100) / 2 };
    case "blind":
    case "up-to-surface":
    default:
      return { distance: magnitude * sign, offset: 0 };
  }
}

/** Where an extruded tool runs: a stretch along the sketch normal, or up to a flat face. */
type Extent =
  | { kind: "span"; from: number; to: number }
  | { kind: "face"; point: Vector3; normal: Vector3; reach: number };

/** The eight corners of a solid's bounding box, world space. */
function boundsCorners(solid: Solid): Vector3[] {
  const [min, max] = solid.boundingBox.bounds;
  return [0, 1, 2, 3, 4, 5, 6, 7].map(
    (i) => new Vector3((i & 1 ? max : min)[0], (i & 2 ? max : min)[1], (i & 4 ? max : min)[2]),
  );
}

const toVector3 = (vector: Vector): Vector3 => new Vector3(vector.x, vector.y, vector.z);

/**
 * The extent of a sketch-based tool given the body it is about to act on.
 *
 * "Through all" runs from one side of the body to the other along the sketch normal, both
 * ways from the sketch plane — measured from the body, never from the feature's `depth`. A
 * cut overshoots slightly so it leaves no skin; a boss stops at the body's extents.
 */
function resolveExtent(
  feature: Feature,
  plane: Plane,
  body: Solid | null,
  operation: BooleanOperation,
  defaultEnd: EndCondition = "blind",
): Extent {
  const endCondition = feature.parameters.endCondition ?? defaultEnd;

  if (endCondition === "up-to-surface") {
    const target = feature.parameters.upToFace;
    if (!target) throw new Error("Select a flat face to end on (Up To Surface)");
    const face = body && findEndFace(body, target);
    if (!face) throw new Error("The face this feature ends on no longer exists — select it again");
    const origin = toVector3(plane.origin);
    const reach = Math.max(...boundsCorners(body).map((corner) => corner.distanceTo(origin)));
    return { kind: "face", point: face.point, normal: face.normal, reach };
  }

  if (endCondition === "through-all" && body) {
    const origin = toVector3(plane.origin);
    const normal = toVector3(plane.zDir);
    const heights = boundsCorners(body).map((corner) => corner.sub(origin).dot(normal));
    const from = Math.min(0, ...heights);
    const to = Math.max(0, ...heights);
    const margin = operation === "join" ? 0 : Math.max(1, (to - from) * 0.01);
    return { kind: "span", from: from - margin, to: to + margin };
  }

  const { distance, offset } = extrusionRange(
    endCondition,
    feature.parameters.depth ?? 10,
    feature.parameters.reversed ?? false,
  );
  return { kind: "span", from: Math.min(offset, offset + distance), to: Math.max(offset, offset + distance) };
}

/** The plane of the flat face a feature ends on: by name, or for a face picked before names
 * existed, the one that still carries the picked point and faces the same way. */
function findEndFace(
  body: Solid,
  target: NonNullable<FeatureParameters["upToFace"]>,
): { point: Vector3; normal: Vector3 } | null {
  if ("names" in target && isNamed(target)) {
    const face = resolveFace(body, target);
    return face && flatFacePlane(face);
  }
  const direction = "normal" in target ? target.normal : target.direction;
  if (!direction) return null;
  const wanted = new Vector3(...direction).normalize();
  const vertex = makeVertex(target.point);
  for (const face of body.faces) {
    if (face.geomType !== "PLANE") continue;
    const normal = toVector3(face.normalAt()).normalize();
    if (normal.dot(wanted) < 1 - 1e-6) continue;
    if (measureDistanceBetween(vertex as never, face as never) <= FACE_PICK_TOLERANCE) {
      return { point: new Vector3(...target.point), normal };
    }
  }
  return null;
}

function flatFacePlane(face: Face): { point: Vector3; normal: Vector3 } {
  const axis = face.geomType === "PLANE" ? faceAxis(face) : null;
  if (!axis) throw new Error("The selected face is no longer flat — select a flat face");
  return { point: new Vector3(...axis.point), normal: new Vector3(...axis.direction).normalize() };
}

/** How far (mm) a picked face may sit from the stored point and still be the same face —
 * only tessellation noise, so a feature never quietly ends on a face that has moved. */
const FACE_PICK_TOLERANCE = 1e-3;

/** A closed 2D outline to extrude, with the entities it was drawn from so the faces they
 * sweep can be named after them. */
interface Profile {
  drawing: Drawing;
  edges: { id: string; points: { x: number; y: number }[] }[];
}

const profileOf = (region: Loop | CircleLoop): Profile => ({ drawing: drawRegion(region), edges: regionEdges(region) });

/** A profile's entities where `plane` puts them in the world. */
const placeEdges = (edges: Profile["edges"], plane: Plane): ProfileEdge[] =>
  edges.map(({ id, points }) => ({
    id,
    points: points.map(({ x, y }) => new Vector3(...planePointToWorld(plane, x, y))),
  }));

const basePlaneOf = (plane: Plane) => ({ origin: toVector3(plane.origin), normal: toVector3(plane.zDir) });

/** Extrudes a profile (minus its holes) over `extent`. Its faces are named under `name`. */
function extrudeProfile(outer: Profile, inner: Profile[], plane: Plane, extent: Extent, name: string): Solid {
  if (extent.kind === "face") return extrudeUpToFace(outer, inner, plane, extent, name);
  return extrudeSpan(outer, inner, plane, extent.from, extent.to, name);
}

function extrudeSpan(
  outer: Profile,
  inner: Profile[],
  plane: Plane,
  from: number,
  to: number,
  name: string,
): Solid {
  const prism = (profile: Profile, low: number, high: number) => {
    const solid = profile.drawing.sketchOnPlane(offsetPlane(plane, low)).extrude(high - low) as Solid;
    // The start is the end nearer the sketch, so it stays the start when reversed.
    const base = offsetPlane(plane, Math.abs(low) <= Math.abs(high) ? low : high);
    return nameSwept(solid, name, basePlaneOf(base), placeEdges(profile.edges, base));
  };

  let solid = prism(outer, from, to);
  // Inner regions become through holes, cut a little past both ends.
  const margin = Math.max(1, (to - from) * 0.01);
  for (const hole of inner) solid = combine(solid, prism(hole, from - margin, to + margin), "cut");
  return solid;
}

/**
 * Extrudes from the sketch plane to a flat face's plane, on whichever side of the sketch it
 * lies. A parallel face is just a distance; for a tilted one the prism is run past the face
 * and everything beyond its plane is trimmed off.
 */
function extrudeUpToFace(
  outer: Profile,
  inner: Profile[],
  plane: Plane,
  { point, normal, reach }: Extract<Extent, { kind: "face" }>,
  name: string,
): Solid {
  const slope = toVector3(plane.zDir).dot(normal);
  if (Math.abs(slope) < 1e-6) throw new Error("The selected face is parallel to the extrude direction");

  // Height of the target plane above each corner of the profile's bounding rectangle.
  const [[minX, minY], [maxX, maxY]] = outer.drawing.boundingBox.bounds;
  const heights = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ].map(([x, y]) => point.clone().sub(new Vector3(...planePointToWorld(plane, x!, y!))).dot(normal) / slope);
  const lowest = Math.min(...heights);
  const highest = Math.max(...heights);
  if (lowest < 1e-6 && highest > -1e-6) {
    throw new Error("The selected face must lie entirely on one side of the sketch profile");
  }

  const forward = lowest > 0;
  if (highest - lowest < 1e-6) {
    const height = heights[0]!;
    return extrudeSpan(outer, inner, plane, Math.min(0, height), Math.max(0, height), name);
  }

  const past = forward ? highest + 1 : lowest - 1;
  const prism = extrudeSpan(outer, inner, plane, Math.min(0, past), Math.max(0, past), name);
  // A block on the target plane covering everything on its far side from the sketch.
  const away = normal.clone().multiplyScalar(Math.sign(slope) * (forward ? 1 : -1));
  const across = perpendicularTo(away);
  const size = 4 * (reach + Math.abs(past) + Math.hypot(maxX - minX, maxY - minY) + Math.hypot(minX, minY));
  const beyond = drawRectangle(size, size)
    .sketchOnPlane(new Plane([point.x, point.y, point.z], [across.x, across.y, across.z], [away.x, away.y, away.z]))
    .extrude(size) as Solid;
  return combine(prism, nameFaces(beyond, () => `${name}:end`), "cut");
}

interface RevolveAxis {
  origin: [number, number, number];
  direction: [number, number, number];
}

/** `profileRegionGroups`'s optional entity filter, from `Feature.parameters.profileEntityIds` —
 * `undefined` (not an empty `Set`) when unset so it takes the whole sketch,
 * its own default, rather than a filter that matches nothing. */
function profileEntityFilter(feature: Feature): ReadonlySet<string> | undefined {
  const ids = feature.parameters.profileEntityIds;
  return ids && ids.length > 0 ? new Set(ids) : undefined;
}

/**
 * Finds the revolve axis for a sketch, in true world coordinates: a line explicitly marked
 * as an axis line takes priority (unambiguous even when the sketch also has an ordinary
 * construction line doing something else, e.g. a mirror axis); otherwise the first
 * construction line's endpoints; otherwise the sketch's local Y axis through the origin.
 *
 * `replicad`'s `revolve` takes its `origin`/`direction` as absolute world coordinates (it
 * feeds them straight to OpenCascade's `makeAx1`, with no notion of "relative to the sketch
 * being revolved"), so a sketch-local 2D point/direction has to be mapped through `plane`
 * (`planePointToWorld`/`planeDirectionToWorld`) before it means anything outside the Front
 * plane — passing the raw local coordinates straight through (as if local and world always
 * agreed) produced a plausible-looking but wrong axis for any other sketch plane.
 *
 * The fallback matters more than it looks: replicad defaults an omitted revolve axis to
 * the sketch plane's own normal, which is coplanar with (not swept around by) a profile
 * drawn flat in local XY, producing a degenerate result rather than a safe no-op — so an
 * explicit in-plane axis must always be supplied.
 */
function revolveAxis(sketch: Sketch, plane: Plane): RevolveAxis {
  const axisLine =
    sketch.entities.find(
      (entity): entity is LineEntity => entity.kind === "line" && entity.construction && !!entity.isAxis,
    ) ??
    sketch.entities.find(
      (entity): entity is LineEntity => entity.kind === "line" && entity.construction,
    );

  if (axisLine) {
    const start = pointById(sketch, axisLine.start);
    const end = pointById(sketch, axisLine.end);
    if (start && end) {
      return {
        origin: planePointToWorld(plane, start.x, start.y),
        direction: planeDirectionToWorld(plane, end.x - start.x, end.y - start.y),
      };
    }
  }

  return { origin: planePointToWorld(plane, 0, 0), direction: planeDirectionToWorld(plane, 0, 1) };
}

function buildRevolveSolid(sketch: Sketch, feature: Feature): Solid | null {
  const groups = profileRegionGroups(sketch, profileEntityFilter(feature));
  if (groups.length === 0) return null;

  const angle = feature.parameters.angle ?? 360;
  const plane = replicadPlaneFor(sketch.planeId);
  const axis = revolveAxis(sketch, plane);

  // Each disjoint contour group (see `profileRegionGroups`'s own doc comment) revolves and
  // cuts its own holes independently, then the whole set fuses into the one body a revolve
  // feature produces — the multi-body counterpart of the single-group loop just below.
  let combined: Solid | null = null;
  const revolve = (region: Loop | CircleLoop): Solid => {
    const profile = profileOf(region);
    const solid = profile.drawing
      .sketchOnPlane(plane)
      .revolve(axis.direction, { origin: axis.origin, angle }) as Solid;
    return nameRevolved(
      solid,
      feature.id,
      { origin: new Vector3(...axis.origin), direction: new Vector3(...axis.direction) },
      placeEdges(profile.edges, plane),
    );
  };
  for (const regions of groups) {
    let solid = revolve(regions.outer);
    // Outer and inner regions sweep the identical axis/angle, so subtracting the swept hole
    // from the swept body is exact — unlike extrude's inner-hole handling, no offset or
    // over-length trick is needed to guarantee the cut fully passes through.
    for (const inner of regions.inner) solid = combine(solid, revolve(inner), "cut");
    combined = combined ? combine(combined, solid, "join") : solid;
  }

  return combined;
}

const AXIS_VECTORS: Record<"x" | "y" | "z", [number, number, number]> = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

/** The plane whose normal is the given axis — what a mirror across that axis reflects through. */
const MIRROR_PLANES: Record<"x" | "y" | "z", "YZ" | "XZ" | "XY"> = {
  x: "YZ",
  y: "XZ",
  z: "XY",
};

function asTransformable(solid: Solid) {
  return solid as unknown as {
    clone: () => Solid;
    translate: (vector: [number, number, number]) => Solid;
    rotate: (angle: number, position: [number, number, number], direction: [number, number, number]) => Solid;
    mirror: (plane: "XY" | "YZ" | "XZ" | Plane, origin?: [number, number, number]) => Solid;
  };
}

/**
 * Builds the union of the *additional* copies a pattern contributes — the seed instance is
 * already part of `current` from its own turn through the rebuild loop, so a pattern only
 * ever adds instances 1..count-1, transformed by `transformAt`.
 *
 * `translate`/`rotate`/`mirror` each free the shape they're called on and return a new one
 * (replicad's shapes are WASM-backed, not garbage collected), so every copy starts from its
 * own `clone()` of the source rather than reusing it directly.
 */
function buildCopies(
  source: Solid,
  feature: Feature,
  count: number,
  transformAt: (index: number, copy: Solid) => Solid,
): Solid | null {
  const instances = Math.max(1, Math.round(count));
  let copies: Solid | null = null;

  for (let index = 1; index < instances; index += 1) {
    const copy = nameCopy(
      transformAt(index, asTransformable(source).clone()),
      source,
      (name) => `${feature.id}/${index}:${name}`,
    );
    copies = copies ? combine(copies, copy, "join") : copy;
  }

  return copies;
}

/** The line a picked edge or face stands for, pointing the way it did when picked. */
function resolveAxis(body: Solid, ref: TopoRef): AxisLine {
  const found = ref.kind === "face" ? resolveFace(body, ref) : resolveEdge(body, ref);
  if (!found) throw new Error(`The selected ${ref.kind} no longer exists — select it again`);
  const axis = ref.kind === "face" ? faceAxis(found as Face) : edgeAxis(found as Edge);
  if (!axis) throw new Error(`The selected ${ref.kind} no longer has a direction — select another`);
  const reversed = ref.direction && new Vector3(...ref.direction).dot(new Vector3(...axis.direction)) < 0;
  if (!reversed) return axis;
  return { point: axis.point, direction: axis.direction.map((value) => -value) as [number, number, number] };
}

function buildLinearPatternSolid(source: Solid, feature: Feature, body: Solid): Solid | null {
  const { axisRef } = feature.parameters;
  const direction = axisRef ? resolveAxis(body, axisRef).direction : AXIS_VECTORS[feature.parameters.axis ?? "x"];
  const spacing = (feature.parameters.distance ?? 20) * (feature.parameters.reversed ? -1 : 1);

  return buildCopies(source, feature, feature.parameters.count ?? 1, (index, copy) =>
    asTransformable(copy).translate([
      direction[0] * spacing * index,
      direction[1] * spacing * index,
      direction[2] * spacing * index,
    ]),
  );
}

/**
 * A point the Circular Pattern's axis passes through.
 *
 * `replicad`'s `rotate` turns a solid about a *line*, so the direction alone is not enough.
 * Documents saved before `patternCentre` existed keep turning about the seed's own
 * bounding-box centre, which is right for a seed that is already a ring (several holes in
 * one feature) and does nothing for a single hole — the replay reports that case.
 */
function circularPatternPivot(source: Solid, feature: Feature): [number, number, number] {
  return feature.parameters.patternCentre ?? source.boundingBox.center;
}

function buildCircularPatternSolid(source: Solid, feature: Feature, body: Solid): Solid | null {
  const { axisRef } = feature.parameters;
  const { point, direction } = axisRef
    ? resolveAxis(body, axisRef)
    : { point: circularPatternPivot(source, feature), direction: AXIS_VECTORS[feature.parameters.axis ?? "z"] };
  const count = Math.max(1, Math.round(feature.parameters.count ?? 1));
  const step = (feature.parameters.angle ?? 360) / count;

  return buildCopies(source, feature, count, (index, copy) =>
    asTransformable(copy).rotate(step * index, point, direction),
  );
}

/** Reflects across a picked flat face, a reference plane, or a world plane, in that order. */
function buildMirrorSolid(source: Solid, feature: Feature, body: Solid): Solid {
  const { axisRef, planeId } = feature.parameters;
  const copy = asTransformable(asTransformable(source).clone());
  let mirrored: Solid;
  if (axisRef) {
    const { point, direction } = resolveAxis(body, axisRef);
    const across = perpendicularTo(new Vector3(...direction));
    mirrored = copy.mirror(new Plane(point, [across.x, across.y, across.z], direction));
  } else if (planeId) {
    if (!activePlaneFeatures.some((candidate) => candidate.id === planeId && candidate.kind === "reference-plane")) {
      throw new Error("The plane this mirrors across no longer exists — select another");
    }
    mirrored = copy.mirror(replicadPlaneFor(planeId));
  } else {
    mirrored = copy.mirror(MIRROR_PLANES[feature.parameters.axis ?? "x"], [0, 0, 0]);
  }
  return nameCopy(mirrored, source, (name) => `${feature.id}/1:${name}`);
}

/**
 * How close (mm) a picked point needs to land to an edge, in the *rebuilt* solid, for that
 * edge to count as "the one picked". Generous enough to absorb the small differences between
 * where the point was picked (against one triangulation of the body) and the freshly
 * rebuilt body's own re-triangulated edges, without being so loose it starts picking up
 * neighbouring edges on a typical small-part scale (`DOCUMENT_SCALE` is 100 mm).
 */
const EDGE_PICK_TOLERANCE = 0.75;

/** How many points along each candidate edge `nearestEdgeTo` samples — fine enough that
 * two edges meeting at a shared vertex (where a coarse start/mid/end sample would tie,
 * since both edges' nearest *sample* is that same shared point) still resolve correctly:
 * at `EDGE_PICK_TOLERANCE` (0.75mm), a pick landing within a fraction of a mm of one edge
 * but merely near the other's endpoint needs a sample spacing well under that margin. On a
 * typical small-part edge length this keeps sample spacing comfortably under 0.1mm. */
const EDGE_SAMPLE_COUNT = 32;

/**
 * Among the real edges on the rebuilt solid within `EDGE_PICK_TOLERANCE` of `point`, the
 * one actually nearest it — approximated by sampling `EDGE_SAMPLE_COUNT` points along each
 * candidate's own parametric curve (replicad's `Edge` exposes no direct "closest point to
 * an external point" query), which is what disambiguates the short, closely-spaced edges a
 * corner or tight-bevel pick tends to land near (exactly the geometry a radius-only match
 * confuses — see `pickedEdgeFilter`'s own doc comment). `null` when nothing is within
 * tolerance at all (a stale pick from before a rebuild changed the body's topology).
 */
export function nearestEdgeTo(solid: Solid, point: [number, number, number]): Edge | null {
  const candidates = new EdgeFinder().withinDistance(EDGE_PICK_TOLERANCE, point).find(solid as unknown as AnyShape);
  if (candidates.length === 0) return null;

  const target = new Vector(point);
  let best: Edge | null = null;
  let bestDistance = Infinity;
  for (const edge of candidates) {
    for (let step = 0; step <= EDGE_SAMPLE_COUNT; step += 1) {
      const sample = edge.pointAt(step / EDGE_SAMPLE_COUNT);
      const distance = sample.sub(target).Length;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = edge;
      }
    }
  }
  return best;
}

/**
 * The edges a Fillet or Chamfer applies to, or undefined for "every edge" — only when
 * nothing was picked. A named pick is found by the faces it lies between, wherever they have
 * moved to; a pick from an older document only has its position. One that is gone throws:
 * rounding fewer edges than asked for, or all of them, would be a silently different part.
 */
export function pickedEdges(solid: Solid, parameters: FeatureParameters): Edge[] | undefined {
  const picks = pickedEdgeRefs(parameters);
  if (picks.length === 0) return undefined;
  const resolved = picks
    .map((ref) => (isNamed(ref) ? resolveEdge(solid, ref) : nearestEdgeTo(solid, ref.point)))
    .filter((edge): edge is Edge => edge !== null);
  const lost = picks.length - resolved.length;
  if (lost > 0) {
    throw new Error(
      `${lost} of ${picks.length} selected edges no longer exist — clear the selection and pick the edges again`,
    );
  }
  return resolved;
}

/** Rounds or bevels the picked edges. A freshly created feature still waiting for its first
 * pick (`edgesPending`) leaves the body as it is. */
function buildBlendedSolid(solid: Solid, feature: Feature, kind: "fillet" | "chamfer"): Solid {
  if (feature.parameters.edgesPending && pickedEdgeRefs(feature.parameters).length === 0) return solid;
  const size = kind === "fillet" ? (feature.parameters.radius ?? 2) : (feature.parameters.distance ?? 1);
  return blendEdges(solid, kind, Math.max(size, 0.05), pickedEdges(solid, feature.parameters), feature.id);
}

/** The faces a Shell opens or a Draft tilts, when they were picked. */
function pickedFaces(solid: Solid, feature: Feature): Face[] | null {
  const refs = feature.parameters.faceRefs ?? [];
  if (refs.length === 0) return null;
  const resolved = refs.map((ref) => resolveFace(solid, ref)).filter((face): face is Face => face !== null);
  const lost = refs.length - resolved.length;
  if (lost > 0) {
    throw new Error(
      `${lost} of ${refs.length} selected faces no longer exist — clear the selection and pick the faces again`,
    );
  }
  return resolved;
}

/** Cosine between a flat face's normal and a direction; 0 for a curved face. */
function faceAlignment(face: Face, direction: Vector3): number {
  return face.geomType === "PLANE" ? toVector3(face.normalAt()).normalize().dot(direction) : 0;
}

/** Hollows the body, opening the picked faces — or with none picked, those facing exactly
 * along the feature's world axis. */
function buildShelledSolid(solid: Solid, feature: Feature): Solid {
  const thickness = Math.max(feature.parameters.thickness ?? 2, 0.1);
  const direction = new Vector3(...AXIS_VECTORS[feature.parameters.axis ?? "z"]);
  const open =
    pickedFaces(solid, feature) ??
    topologyOf(solid).faces.filter((face) => faceAlignment(face, direction) > 1 - 1e-9);
  return shellSolid(solid, thickness, open, feature.id);
}

/** Tilts the picked faces — or with none picked, both walls square to the feature's world
 * axis — about the neutral plane: a picked flat face, or the horizontal plane through the
 * origin with Z as the pull direction. */
function buildDraftedSolid(solid: Solid, feature: Feature): Solid {
  const { neutralFace } = feature.parameters;
  let neutral = { point: new Vector3(), direction: new Vector3(0, 0, 1) };
  if (neutralFace) {
    const face = resolveFace(solid, neutralFace);
    if (!face) throw new Error("The neutral face no longer exists — select it again");
    const { point, normal } = flatFacePlane(face);
    neutral = { point, direction: normal };
  }

  const direction = new Vector3(...AXIS_VECTORS[feature.parameters.axis ?? "x"]);
  const faces =
    pickedFaces(solid, feature) ??
    topologyOf(solid).faces.filter((face) => Math.abs(faceAlignment(face, direction)) > 1 - 1e-9);
  if (faces.length === 0) throw new Error("No face points along this axis — select the faces to draft");
  if (faces.some((face) => Math.abs(faceAlignment(face, neutral.direction)) > 1 - 1e-6)) {
    throw new Error("A face square to the pull direction can't be drafted — choose another face or axis");
  }
  return draftFaces(solid, feature.parameters.angle ?? 3, faces, neutral, feature.id);
}

function buildFeatureSolid(sketch: Sketch, feature: Feature, extentOn: (plane: Plane) => Extent): Solid | null {
  const groups = profileRegionGroups(sketch, profileEntityFilter(feature));
  if (groups.length === 0) return null;

  const plane = replicadPlaneFor(sketch.planeId);
  const extent = extentOn(plane);

  // Each disjoint contour group (see `profileRegionGroups`'s own doc comment) extrudes and
  // cuts its own holes independently, then the whole set fuses into the one body an Extrude
  // feature produces — e.g. two separate bosses from one sketch, not one contour silently
  // "cutting" the other when they don't even overlap.
  let combined: Solid | null = null;
  for (const regions of groups) {
    const solid = extrudeProfile(profileOf(regions.outer), regions.inner.map(profileOf), plane, extent, feature.id);
    combined = combined ? combine(combined, solid, "join") : solid;
  }
  return combined;
}

/**
 * Builds a rib: a thin wall extruded from the first non-construction line in the sketch,
 * thickened symmetrically by `thickness` on either side of that line, then extruded to
 * `depth`/`endCondition` the same way `buildFeatureSolid` does.
 *
 * A real Rib normally extends automatically until it meets the existing body's faces — this
 * app instead extrudes to an explicit end condition, the same as any other sketch-based feature; the user controls how far the
 * rib reaches rather than it being inferred. Only a single straight segment is supported for
 * now, not a connected chain of several — a zigzag rib is a real follow-up, not
 * fundamentally different, just needing the same multi-segment walk this doesn't have yet.
 */
function buildRibSolid(sketch: Sketch, feature: Feature, extentOn: (plane: Plane) => Extent): Solid | null {
  const line = sketch.entities.find(
    (entity): entity is LineEntity => entity.kind === "line" && !entity.construction,
  );
  if (!line) return null;

  const start = pointById(sketch, line.start);
  const end = pointById(sketch, line.end);
  if (!start || !end) return null;

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-6) return null;

  const halfThickness = Math.max(feature.parameters.thickness ?? 2, 0.05) / 2;
  const perpX = (-dy / length) * halfThickness;
  const perpY = (dx / length) * halfThickness;

  const corners = [
    { x: start.x + perpX, y: start.y + perpY },
    { x: end.x + perpX, y: end.y + perpY },
    { x: end.x - perpX, y: end.y - perpY },
    { x: start.x - perpX, y: start.y - perpY },
  ] as const;
  const wallProfile: Profile = {
    drawing: draw([corners[0].x, corners[0].y])
      .lineTo([corners[1].x, corners[1].y])
      .lineTo([corners[2].x, corners[2].y])
      .lineTo([corners[3].x, corners[3].y])
      .close(),
    edges: ["left", "far", "right", "near"].map((id, index) => ({
      id,
      points: [corners[index]!, corners[(index + 1) % 4]!],
    })),
  };

  const plane = replicadPlaneFor(sketch.planeId);
  return extrudeProfile(wallProfile, [], plane, extentOn(plane), feature.id);
}

/** Standard general-purpose twist-drill point angle (included), matching Autodesk Hole
 * Wizard's own default for "Angle Drill Point" — half of this is the cone's half-angle. */
const DRILL_POINT_INCLUDED_ANGLE_DEGREES = 118;

/**
 * The extra conical tip a real twist drill leaves at the bottom of a blind hole, for
 * `drillPoint: "angle"` — purely additive (fused onto the already-built cylindrical tool),
 * so `drillPoint: "flat"` (the default, and the only option before this existed) is
 * completely unaffected. `cylinderEndZ` is the Z the plain cylindrical tool already ends
 * at; `direction` is which way it was cut (matching `extrusionRange`'s own sign
 * convention), so the cone's apex extends a little further the same way rather than back
 * into the cylinder it's attached to. `cylinderEndZ`/`tipZ` are both distances along the
 * hole's own sketch plane normal, not world Z — `offsetPlane` places each circle's sketch
 * at the right point along `plane` itself, the plane-object counterpart of the numeric
 * z-offset a named-plane string would take (see `offsetPlane`'s own note on why that
 * argument can't just be forwarded to `sketchOnPlane` once `plane` is already an object).
 */
function buildDrillPointCone(
  plane: Plane,
  x: number,
  y: number,
  radius: number,
  cylinderEndZ: number,
  direction: number,
): Solid {
  const halfAngleRadians = (DRILL_POINT_INCLUDED_ANGLE_DEGREES / 2) * (Math.PI / 180);
  const coneHeight = radius / Math.tan(halfAngleRadians);
  const tipZ = cylinderEndZ + direction * coneHeight;

  const base = drawCircle(radius).translate(x, y).sketchOnPlane(offsetPlane(plane, cylinderEndZ));
  // A true zero-radius loft endpoint isn't reliably supported, so the "point" is a very
  // small circle instead — small enough that the taper still reads as a sharp drill tip.
  const tip = drawCircle(Math.max(radius * 0.02, 0.01)).translate(x, y).sketchOnPlane(offsetPlane(plane, tipZ));
  return (base as unknown as { loftWith: (other: unknown) => Solid }).loftWith(tip);
}

/**
 * A hole's optional counterbore/spotface/countersink recess, as a standalone tool fused
 * onto the main cylindrical cut — always starts at the sketch plane itself (`Z = 0`, the
 * surface the hole was placed on) and extends `direction` into the material, the same
 * side the main hole cuts toward. Counterbore and spotface are both a plain wider
 * cylinder (Inventor doesn't distinguish them geometrically either — spotface is just a
 * shallow counterbore by convention); countersink is a truncated cone widening from the
 * hole's own radius up to the seat radius, sized from the seat's included angle so the
 * taper meets the through-hole at exactly its own diameter rather than leaving a step.
 *
 * `direction`/`seatDepthOrAngle` are both relative to the hole's own sketch plane, same as
 * `buildDrillPointCone` — see `offsetPlane`'s own note on why the countersink's narrow end
 * needs a plane moved along its own normal rather than a numeric `sketchOnPlane` origin.
 */
function buildSeatTool(
  plane: Plane,
  x: number,
  y: number,
  holeRadius: number,
  seatType: "counterbore" | "spotface" | "countersink",
  seatDiameter: number,
  seatDepthOrAngle: number,
  direction: number,
): Solid {
  const seatRadius = Math.max(seatDiameter / 2, holeRadius + 0.1);

  if (seatType === "countersink") {
    const halfAngleRadians = (seatDepthOrAngle / 2) * (Math.PI / 180);
    const depth = Math.max((seatRadius - holeRadius) / Math.max(Math.tan(halfAngleRadians), 1e-3), 0.05);
    const wide = drawCircle(seatRadius).translate(x, y).sketchOnPlane(plane);
    const narrow = drawCircle(holeRadius).translate(x, y).sketchOnPlane(offsetPlane(plane, direction * depth));
    return (wide as unknown as { loftWith: (other: unknown) => Solid }).loftWith(narrow);
  }

  const depth = Math.max(seatDepthOrAngle, 0.1);
  return drawCircle(seatRadius).translate(x, y).sketchOnPlane(plane).extrude(direction * depth) as Solid;
}

/** Radius of a hole tool's cylindrical face, measured from the hole's own centre line. */
function cylinderRadius(face: Face, plane: Plane, centre: { x: number; y: number }): number {
  const rim = toVector3(face.edges[0]!.pointAt(0)).sub(new Vector3(...planePointToWorld(plane, centre.x, centre.y)));
  return rim.addScaledVector(toVector3(plane.zDir), -rim.dot(toVector3(plane.zDir))).length();
}

/**
 * Builds the union of one cylindrical cut per point placed in the hole's sketch — a Hole
 * Wizard feature always cuts (there is no join/intersect for it), and one feature can carry
 * several holes at once the same way a real Hole Wizard places a whole pattern of them from
 * one dialog. `radius` is already resolved to its final value by the time this runs, whether
 * that came from a plain number (a simple hole) or a clearance/tap-drill lookup in
 * `data/holeStandards.ts` (see `PropertyManager.tsx`'s Hole Wizard section) — this function
 * has no notion of standards or fasteners, only a radius and an end condition, same as
 * `buildFeatureSolid`. `seatType`/`drillPoint` add optional
 * extra tools (see `buildSeatTool`/`buildDrillPointCone`), fused onto each point's own
 * cylinder before it joins the rest.
 */
function buildHoleSolid(sketch: Sketch, feature: Feature, extentOn: (plane: Plane) => Extent): Solid | null {
  const points = sketch.entities
    .filter((entity): entity is PointEntity => entity.kind === "point")
    .map((entity) => ({ id: entity.id, at: pointById(sketch, entity.at) }))
    .flatMap(({ id, at }) => (at ? [{ id, x: at.x, y: at.y }] : []));
  if (points.length === 0) return null;

  const radius = Math.max(feature.parameters.radius ?? 3, 0.05);
  const endCondition = feature.parameters.endCondition ?? "through-all";
  const reversed = feature.parameters.reversed ?? false;
  const plane = replicadPlaneFor(sketch.planeId);
  const extent = extentOn(plane);

  const seatType = feature.parameters.seatType ?? "none";
  // Which way the hole cuts, for the seat/drill-point tools' own `direction`. Up To Surface
  // goes to whichever side the face is on; the others follow `reversed` (a through-all hole
  // runs both ways, so it has no single "into the material" side of its own).
  const cutDirection =
    extent.kind === "face"
      ? Math.sign(
          extent.point.clone().sub(toVector3(plane.origin)).dot(extent.normal) / toVector3(plane.zDir).dot(extent.normal),
        ) || 1
      : reversed
        ? -1
        : 1;
  const addsDrillPoint = feature.parameters.drillPoint === "angle" && endCondition === "blind";

  let solid: Solid | null = null;
  for (const point of points) {
    let tool = extrudeProfile(
      { drawing: drawCircle(radius).translate(point.x, point.y), edges: [] },
      [],
      plane,
      extent,
      feature.id,
    );

    if (addsDrillPoint && extent.kind === "span") {
      const cone = buildDrillPointCone(plane, point.x, point.y, radius, reversed ? extent.from : extent.to, cutDirection);
      tool = combine(tool, cone, "join");
    }

    if (seatType !== "none") {
      const seatDiameter = feature.parameters.seatDiameter ?? radius * 2 * 1.8;
      const seatDepthOrAngle = feature.parameters.seatDepthOrAngle ?? (seatType === "countersink" ? 90 : radius);
      const seat = buildSeatTool(plane, point.x, point.y, radius, seatType, seatDiameter, seatDepthOrAngle, cutDirection);
      tool = combine(tool, seat, "join");
    }

    // Named by what each face is rather than by order, so adding a seat or changing a
    // diameter leaves the names of the rest alone.
    nameFaces(tool, (face) => {
      const part =
        face.geomType === "PLANE"
          ? "flat"
          : face.geomType === "CYLINDRE"
            ? Math.abs(cylinderRadius(face, plane, point) - radius) < 1e-4
              ? "wall"
              : "seat"
            : "cone";
      return `${feature.id}:${point.id}:${part}`;
    });
    solid = solid ? combine(solid, tool, "join") : tool;
  }

  return solid;
}

/**
 * Builds a loft blending two or more sketches' outer profiles.
 *
 * Profiles on distinct parallel planes (e.g. a default plane and offset reference planes)
 * are lofted where they really are, in the order the sketches were selected. Profiles that
 * all share one plane are instead spread evenly along its normal over the feature's own
 * `depth` — the original behaviour, kept so older documents rebuild unchanged.
 *
 * Holes loft too: each hole of the first profile is matched to the nearest unused hole of
 * the next one, so every profile needs the same number of them.
 *
 * The caller guarantees the sketches either share one `planeId` or sit on pairwise distinct
 * parallel planes (`loftPlanesUsable`).
 */
function buildLoftSolid(sketches: Sketch[], feature: Feature): Solid | null {
  const profiles: ProfileRegions[] = [];
  for (const sketch of sketches) {
    const groups = profileRegionGroups(sketch);
    if (groups.length === 0) return null;
    if (groups.length > 1) throw new Error("Each loft sketch needs exactly one outer profile");
    profiles.push(groups[0]!);
  }

  const samePlane = sketches.every((sketch) => sketch.planeId === sketches[0]!.planeId);
  const totalDepth = feature.parameters.depth ?? 20;
  const spacing = sketches.length > 1 ? totalDepth / (sketches.length - 1) : 0;
  const plane = replicadPlaneFor(sketches[0]!.planeId);

  // Profiles on distinct (parallel) planes loft between where they really are; profiles
  // sharing one plane fall back to being spread along its normal by `depth`.
  const loft = (regions: (Loop | CircleLoop)[]): Solid => {
    const [base, ...rest] = regions.map((region, index) =>
      drawRegion(region).sketchOnPlane(
        samePlane ? offsetPlane(plane, spacing * index) : replicadPlaneFor(sketches[index]!.planeId),
      ),
    );
    const solid = (base as unknown as { loftWith: (others: unknown[]) => Solid }).loftWith(rest);
    return nameSwept(solid, feature.id, basePlaneOf(plane), placeEdges(regionEdges(regions[0]!), plane));
  };

  let solid = loft(profiles.map((profile) => profile.outer));
  for (const holes of matchLoftHoles(profiles, sketches)) solid = combine(solid, loft(holes), "cut");
  return solid;
}

/** The holes of a loft's profiles as one chain per hole, first profile to last. */
function matchLoftHoles(profiles: ProfileRegions[], sketches: Sketch[]): (Loop | CircleLoop)[][] {
  const count = profiles[0]!.inner.length;
  if (profiles.some((profile) => profile.inner.length !== count)) {
    throw new Error("Loft profiles must all have the same number of holes");
  }

  const centre = (region: Loop | CircleLoop, index: number): Vector3 => {
    const points = "radius" in region ? [region.centre] : region.outline;
    const x = points.reduce((sum, point) => sum + point.x, 0) / points.length;
    const y = points.reduce((sum, point) => sum + point.y, 0) / points.length;
    return new Vector3(...planePointToWorld(replicadPlaneFor(sketches[index]!.planeId), x, y));
  };

  const chains = profiles[0]!.inner.map((hole) => [hole]);
  for (let index = 1; index < profiles.length; index += 1) {
    const unused = [...profiles[index]!.inner];
    for (const chain of chains) {
      const from = centre(chain[index - 1]!, index - 1);
      const distances = unused.map((hole) => centre(hole, index).distanceTo(from));
      chain.push(unused.splice(distances.indexOf(Math.min(...distances)), 1)[0]!);
    }
  }
  return chains;
}

/** Whether a multi-plane loft's sketches sit on parallel, pairwise distinct planes. */
function loftPlanesUsable(sketches: Sketch[], features: readonly PlaneFeature[]): boolean {
  const frames = sketches.map((sketch) => planeFrame(sketch.planeId, features));
  const first = frames[0]!;
  if (frames.some((frame) => Math.abs(Math.abs(frame.normal.dot(first.normal)) - 1) > 1e-6)) return false;
  const offsets = frames.map((frame) => frame.origin.dot(first.normal));
  return offsets.every((offset, index) => offsets.every((other, j) => j === index || Math.abs(other - offset) > 1e-6));
}

/** Any world vector not parallel to `direction`, for building a stable perpendicular basis. */
function perpendicularTo(direction: Vector3): Vector3 {
  const helper = Math.abs(direction.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
  return new Vector3().crossVectors(direction, helper).normalize();
}

/** The world-space frame a sketch's plane maps onto, as a replicad `Plane` object — origin
 * and orientation from `planeFrame` (world origin for a default plane; offset, flipped or
 * frozen for a user reference plane), the same frame the viewport draws the sketch in.
 *
 * Every sketch-based feature builder below (`buildFeatureSolid`, `buildRevolveSolid`,
 * `buildHoleSolid`, `buildRibSolid`, `buildLoftSolid`) embeds its sketch's own 2D profile
 * via this plane instead of the kernel's literal "XY" plane, so the resulting solid already
 * sits in true world position/orientation the moment it's built — not just when displayed.
 * `buildSweepSolid` already worked this way (see its own doc comment); the others used to
 * build everything in a shared local "XY" frame regardless of the sketch's real plane, and
 * rely on a single whole-mesh cosmetic rotation (the last-built feature's own plane) for
 * *display* only, while `current.fuse()/cut()` combined the un-transformed local solids
 * directly — correct only when every feature in the document happened to share one plane
 * that was also the kernel's literal "XY" (`REFERENCE_PLANES`'s Front plane, not
 * coincidentally the default), and silently wrong geometry otherwise: a boolean between a
 * Top-plane feature and a Front-plane feature combined two solids that were each built as if
 * *they* were on Front, not their own actual plane. */
function replicadPlaneFor(planeId: string): Plane {
  const frame = planeFrame(planeId, activePlaneFeatures);
  const { origin, xDir, normal } = frame;
  return new Plane([origin.x, origin.y, origin.z], [xDir.x, xDir.y, xDir.z], [normal.x, normal.y, normal.z]);
}

/**
 * The full feature list of the rebuild currently replaying, so `replicadPlaneFor` can
 * resolve a sketch on a user reference plane (offset, flipped, chained) without threading
 * the list through every builder. `rebuildDocumentSync` is synchronous, sets this on entry
 * and restores it on exit, so no other rebuild can observe it mid-replay.
 */
let activePlaneFeatures: readonly PlaneFeature[] = [];

/** Cache-key fragment for a plane's resolved placement (see `segmentHash`'s `planeKey`). */
function planeKeyFor(features: readonly PlaneFeature[]) {
  return (planeId: string): string => {
    const { origin, quaternion } = planeFrame(planeId, features);
    return [origin.x, origin.y, origin.z, quaternion.x, quaternion.y, quaternion.z, quaternion.w]
      .map((value) => value.toFixed(9))
      .join(",");
  };
}

/** A local-plane 2D point (its implicit local Z is always 0 — a sketch lies in its plane)
 * mapped into the world coordinates `plane` itself places it at — origin AND
 * orientation both apply, unlike `planeDirectionToWorld` below. Used wherever a sketch-local
 * 2D coordinate (a revolve axis's origin point) has to become a real 3D point for a kernel
 * call that doesn't take a plane-relative frame itself (`revolution`'s own `center`). */
function planePointToWorld(plane: Plane, x: number, y: number): [number, number, number] {
  const world = plane.toWorldCoords([x, y, 0]);
  return [world.x, world.y, world.z];
}

/** A local-plane 2D DIRECTION (a revolve axis's own direction, which — unlike a point — has
 * no position to translate, only an orientation to rotate) mapped into world space by
 * `plane`'s own basis vectors. */
function planeDirectionToWorld(plane: Plane, x: number, y: number): [number, number, number] {
  const world = plane.xDir.multiply(x).add(plane.yDir.multiply(y));
  return [world.x, world.y, world.z];
}

/** `plane`, moved `distance` along its own normal — the plane-object counterpart of the
 * numeric z-offset `sketchOnPlane(planeName, zOffset)` accepts for a named plane string.
 * replicad's own `sketchOnPlane` silently drops that second argument once `plane` is already
 * a `Plane` instance (it only forwards `origin` to `makePlane` on the *string* overload), so
 * a tool that needs to sit a known distance along the sketch plane's normal — a drill
 * point's cone apex, a countersink's narrower end — has to arrive already offset like this,
 * not via a second `sketchOnPlane` argument that would be silently ignored. */
function offsetPlane(plane: Plane, distance: number): Plane {
  return distance === 0 ? plane : plane.translateTo(plane.origin.add(plane.zDir.multiply(distance)));
}

/**
 * Resolves the sweep path from `pathSketch`: a spline's points if it has one (a curved path —
 * springs, handles, pipes with bends), otherwise a construction line's two endpoints (a
 * straight path, the same "first construction entity" convention `revolveAxis` already uses
 * for a revolve's axis). A spline doesn't need to be a *construction* spline the way the
 * line does.
 */
function sweepPathPoints(pathSketch: Sketch): { x: number; y: number }[] | null {
  const spline = pathSketch.entities.find((entity): entity is SplineEntity => entity.kind === "spline");
  if (spline) {
    const points = spline.points
      .map((id) => pointById(pathSketch, id))
      .filter((point): point is NonNullable<typeof point> => point !== undefined);
    return points.length >= 2 ? points : null;
  }

  const axisLine = pathSketch.entities.find(
    (entity): entity is LineEntity => entity.kind === "line" && entity.construction,
  );
  if (!axisLine) return null;

  const start = pointById(pathSketch, axisLine.start);
  const end = pointById(pathSketch, axisLine.end);
  return start && end ? [start, end] : null;
}

/**
 * Builds a sweep: `profileSketch`'s closed regions, holes included, carried along the path
 * defined by `pathSketch`'s first spline or construction line.
 *
 * The profile is swept from exactly where it was sketched, so one end of the path has to lie
 * on the profile's plane; a path drawn the other way round is swept from its far end. The
 * one exception is a path that starts out *inside* the profile's own plane (both drawn on
 * the same plane, typically). It cannot sweep that profile in place, so the sketch origin is
 * put on the path's start and the profile turned square to it.
 *
 * `genericSweep`, replicad's lower-level pipe-sweep function, is used directly rather than
 * `Sketch.sweepSketch`, whose `(plane, origin)` callback did not honour the supplied plane.
 */
function buildSweepSolid(profileSketch: Sketch, pathSketch: Sketch, name: string): Solid | null {
  const groups = profileRegionGroups(profileSketch);
  if (groups.length === 0) return null;

  let pathPoints = sweepPathPoints(pathSketch);
  if (!pathPoints) return null;

  const world = (point: { x: number; y: number }) =>
    sketchToWorld(pathSketch.planeId, point.x, point.y, activePlaneFeatures);
  const startTangent = (points: { x: number; y: number }[]) => world(points[1]!).sub(world(points[0]!)).normalize();

  const drawnPlane = replicadPlaneFor(profileSketch.planeId);
  const normal = toVector3(drawnPlane.zDir);
  const onProfilePlane = (point: { x: number; y: number }) =>
    Math.abs(world(point).sub(toVector3(drawnPlane.origin)).dot(normal)) < 1e-4;

  if (!onProfilePlane(pathPoints[0]!) && onProfilePlane(pathPoints[pathPoints.length - 1]!)) {
    pathPoints = [...pathPoints].reverse();
  }
  const tangent = startTangent(pathPoints);
  if (tangent.lengthSq() < 1e-12) return null;

  let profilePlane = drawnPlane;
  if (Math.abs(tangent.dot(normal)) < 1e-3) {
    const start = world(pathPoints[0]!);
    const across = perpendicularTo(tangent);
    profilePlane = new Plane(
      [start.x, start.y, start.z],
      [across.x, across.y, across.z],
      [tangent.x, tangent.y, tangent.z],
    );
  } else if (!onProfilePlane(pathPoints[0]!)) {
    throw new Error("One end of the sweep path must lie on the profile sketch's plane");
  }

  const pathDrawing =
    pathPoints.length === 2
      ? draw([pathPoints[0]!.x, pathPoints[0]!.y])
          .lineTo([pathPoints[1]!.x, pathPoints[1]!.y])
          .done()
      : drawPointsInterpolation(pathPoints.map((point): [number, number] => [point.x, point.y]));
  const pathPlane = replicadPlaneFor(pathSketch.planeId);
  const wireOf = (drawing: Drawing, plane: Plane) =>
    (drawing.sketchOnPlane(plane) as unknown as { wire: unknown }).wire as never;
  const sweep = (region: Loop | CircleLoop): Solid =>
    nameSwept(
      genericSweep(wireOf(drawRegion(region), profilePlane), wireOf(pathDrawing, pathPlane), {}) as Solid,
      name,
      basePlaneOf(profilePlane),
      placeEdges(regionEdges(region), profilePlane),
    );

  let combined: Solid | null = null;
  for (const { outer, inner } of groups) {
    let solid = sweep(outer);
    for (const hole of inner) solid = combine(solid, sweep(hole), "cut");
    combined = combined ? combine(combined, solid, "join") : solid;
  }
  return combined;
}

/** Combines `addition` into the body. The first feature has nothing to combine with yet, so
 * it simply *is* the body, whatever its operation. */
function applyOperation(base: Solid | null, addition: Solid, operation: BooleanOperation): Solid {
  return base ? combine(base, addition, operation) : addition;
}

/**
 * Rebuilds the document's geometry from its feature history.
 *
 * Only features above the rollback bar and not suppressed take part, so rolling back
 * genuinely re-evaluates the model rather than just hiding rows in the tree.
 *
 * Rather than replaying from scratch every time, the rebuild resumes from the cached
 * checkpoint prefix whose content keys still match (`rebuildCache.ts`) and replays only
 * the features from the first change onward — editing the last feature of a deep history
 * costs one feature, not the whole chain. Every clean replayed prefix becomes the new
 * cache, so the next edit starts from wherever this one ended.
 */
export async function rebuildDocument(
  features: Feature[],
  sketches: Record<string, Sketch>,
  persist = true,
): Promise<RebuildResult> {
  await initKernel();
  return rebuildDocumentSync(features, sketches, persist);
}

/**
 * Replay and consume the current shape in one turn once OpenCASCADE is ready.
 *
 * `persist` is false for a throwaway preview rebuild (`geometryStore.ts`'s `rebuildPreview`,
 * run continuously while Fillet/Chamfer's edge-pick mode is open with one feature forced
 * `suppressed` to show the body as it was before the feature being edited) — it must never
 * promote its own result into the shared `checkpoints` chain or `currentShape`, since every
 * other consumer of those (Export, Measure/Mass Properties/Check Geometry,
 * `drawingProjection.ts`) has to keep reading the last *confirmed* tree's shape even while a
 * preview is live, not whatever a suppressed-feature preview happened to build most
 * recently. The replay itself still freely *reads* the existing confirmed `checkpoints` to
 * resume from the longest matching prefix — replicad's own boolean/transform ops
 * (`fuse`/`cut`/`translate`/…) always build a new shape from their operands rather than
 * mutating them, so a preview resuming from a confirmed checkpoint's `current` can't corrupt
 * it — only the three lines that write `checkpoints`/`currentShape` back out are skipped.
 */
export function rebuildDocumentSync(
  features: Feature[],
  sketches: Record<string, Sketch>,
  persist = true,
): RebuildResult {
  const previousPlaneFeatures = activePlaneFeatures;
  activePlaneFeatures = features;
  try {
    return replay(features, sketches, persist);
  } finally {
    activePlaneFeatures = previousPlaneFeatures;
  }
}

/** Features that modify the whole body in place instead of adding or removing a solid. */
const DRESS_UP_KINDS: ReadonlySet<Feature["kind"]> = new Set(["fillet", "chamfer", "shell", "draft"]);

function changesVolume(before: Solid, after: Solid): boolean {
  const volume = measureVolume(before as never);
  return Math.abs(measureVolume(after as never) - volume) > Math.max(1e-6, Math.abs(volume) * 1e-9);
}

function replay(features: Feature[], sketches: Record<string, Sketch>, persist: boolean): RebuildResult {
  // Suppressed features never reach the kernel, so the cache addresses the *evaluated*
  // list — un-suppressing a feature inserts it into that list and shifts every key after
  // it, which is exactly the divergence the prefix match exists to catch.
  const evaluated = features.filter((candidate) => !candidate.suppressed);
  // OCCT booleans can change tolerances on an imported body's shared topology. Rebuild
  // every import from its embedded B-Rep and only cache the features before it.
  const firstImport = evaluated.findIndex((candidate) => candidate.kind === "imported");
  const cacheableFeatures = firstImport === -1 ? evaluated : evaluated.slice(0, firstImport);
  const keys = prefixKeys(cacheableFeatures, sketches, planeKeyFor(features));

  const errors: Record<string, string> = {};
  let current: Solid | null = null;

  // Each modelling feature's own contribution, keyed by feature id, so a pattern or mirror
  // referencing an earlier feature can transform and re-combine just that feature's shape
  // rather than the whole cumulative body built up to that point.
  const featureSolids = new Map<string, { solid: Solid; operation: BooleanOperation }>();
  // Reference planes that follow a face, where this replay has found them.
  const planeFrames = new Map<string, StoredFrame>();
  const placePlane = (id: string, frame: StoredFrame) => {
    planeFrames.set(id, frame);
    activePlaneFeatures = activePlaneFeatures.map((candidate) =>
      candidate.id === id ? { ...candidate, parameters: { ...candidate.parameters, frame } } : candidate,
    );
  };

  // Resume from the longest cached prefix whose content still matches; `start` is the
  // first evaluated index that has to actually be replayed. A fresh process (or a
  // document switch, which changes feature content at index 0) starts at zero.
  const start = longestReusablePrefix(
    checkpoints.map((checkpoint) => checkpoint.key),
    keys,
  );
  lastReplayedFrom = start;
  if (start > 0) {
    const resume = checkpoints[start - 1]!;
    current = resume.current;
    for (const [id, entry] of resume.featureSolids) featureSolids.set(id, { ...entry });
    for (const [id, frame] of resume.planeFrames ?? []) placePlane(id, frame);
  }

  // The chain this rebuild leaves behind: the kept prefix, plus a fresh checkpoint for
  // every replayed feature whose prefix stayed clean.
  const newChain: RebuildCheckpoint<Solid>[] = checkpoints.slice(0, start);

  const recordCheckpoint = (index: number) => {
    if (index < start || index >= keys.length || index >= MAX_CHECKPOINTS) return;
    // An errored prefix must never be checkpointed: an error can be fixed by something
    // outside the document (an imported shape re-registered, kernel state), so the state
    // after it has to be re-derived, not trusted.
    if (Object.keys(errors).length > 0) return;
    newChain[index] = {
      key: keys[index]!,
      current,
      featureSolids: new Map(featureSolids),
      planeFrames: new Map(planeFrames),
    };
  };

  for (let index = 0; index < evaluated.length; index++) {
    if (index < start) continue;

    // The state right now is the end of the *previous* feature — exactly what its
    // checkpoint records. Recording at the top of the loop rather than the bottom means
    // every early `continue` in the body below still leaves the checkpoint behind,
    // without duplicating recording code into each branch.
    if (index > start) recordCheckpoint(index - 1);

    const feature = evaluated[index]!;

    if (feature.kind === "reference-plane") {
      const { faceRef, frame } = feature.parameters;
      if (!faceRef || !frame) continue;
      try {
        const face = current && resolveFace(current, faceRef);
        if (!face) throw new Error("The face this plane lies on no longer exists — the plane stays where it was");
        const { point, normal } = flatFacePlane(face);
        const moved = frameOnFace(frame, point, normal);
        if (moved !== frame) placePlane(feature.id, moved);
      } catch (error) {
        errors[feature.id] = error instanceof Error ? error.message : "The plane could not be placed";
      }
      continue;
    }

    if (feature.kind === "imported") {
      try {
        const brep = feature.parameters?.importedBrep;
        const imported = brep ? (deserializeShape(brep) as Solid) : getImportedShape(feature.id);
        if (!imported) throw new Error("Imported geometry is no longer loaded");
        nameFaces(imported, (_, face) => `${feature.id}:face${face}`);
        current = applyOperation(current, imported, "join");
        featureSolids.set(feature.id, { solid: imported, operation: "join" });
      } catch (error) {
        errors[feature.id] = error instanceof Error ? error.message : "Imported geometry could not be read";
      }
      continue;
    }

    const isExtrudeKind = feature.kind === "extrude" || feature.kind === "cut-extrude";
    const isRevolveKind = feature.kind === "revolve" || feature.kind === "cut-revolve";
    const isHoleKind = feature.kind === "hole";
    const isPatternKind =
      feature.kind === "linear-pattern" || feature.kind === "circular-pattern" || feature.kind === "mirror";

    if (isPatternKind) {
      const sourceId = feature.parents.find((parent) => featureSolids.has(parent));
      const source = sourceId ? featureSolids.get(sourceId) : undefined;
      const sourceKind = evaluated.find((candidate) => candidate.id === sourceId)?.kind;
      if (sourceKind && DRESS_UP_KINDS.has(sourceKind)) {
        // A dress-up has no solid of its own — what it recorded is the whole body.
        errors[feature.id] = `A ${sourceKind} can't be repeated on its own — pattern the feature it was applied to`;
        continue;
      }
      if (!source) {
        errors[feature.id] = "No feature selected to pattern";
        continue;
      }
      if (!current) {
        errors[feature.id] = "Nothing to pattern: add a boss feature first";
        continue;
      }

      try {
        const patterned =
          feature.kind === "linear-pattern"
            ? buildLinearPatternSolid(source.solid, feature, current)
            : feature.kind === "circular-pattern"
              ? buildCircularPatternSolid(source.solid, feature, current)
              : buildMirrorSolid(source.solid, feature, current);

        if (!patterned) {
          errors[feature.id] = "Increase the instance count to add copies";
          continue;
        }

        const result = applyOperation(current, patterned, source.operation);
        if (feature.kind === "circular-pattern" && !changesVolume(current, result)) {
          errors[feature.id] = "The copies land on the original — set the pattern's centre";
          continue;
        }
        current = result;
        // Seed and copies together, so this pattern can itself be patterned or mirrored.
        featureSolids.set(feature.id, {
          solid: combine(source.solid, patterned, "join"),
          operation: source.operation,
        });
      } catch (error) {
        errors[feature.id] = error instanceof Error ? error.message : "Pattern failed";
      }
      continue;
    }

    // Fillet/Chamfer/Shell/Draft all act on the body as a whole (dress-up features, not
    // built from a sketch), so unlike an extrude/revolve/hole they need no `parents` lookup
    // — whatever `current` is by this point in the history is what they modify in place.
    if (DRESS_UP_KINDS.has(feature.kind)) {
      if (!current) {
        errors[feature.id] = `Nothing to ${feature.kind}: add a boss feature first`;
        continue;
      }
      try {
        current =
          feature.kind === "fillet" || feature.kind === "chamfer"
            ? buildBlendedSolid(current, feature, feature.kind)
            : feature.kind === "shell"
              ? buildShelledSolid(current, feature)
              : buildDraftedSolid(current, feature);
        featureSolids.set(feature.id, { solid: current, operation: "join" });
      } catch (error) {
        errors[feature.id] = error instanceof Error ? error.message : `${feature.kind} failed`;
      }
      continue;
    }

    if (feature.kind === "loft") {
      const sketchIds = feature.parents.filter((parent) => sketches[parent]);
      if (sketchIds.length < 2) {
        errors[feature.id] = "Select at least two sketches to loft between";
        continue;
      }

      const loftSketches = sketchIds.map((id) => sketches[id]);
      const planeId = loftSketches[0].planeId;
      const samePlane = loftSketches.every((sketch) => sketch.planeId === planeId);
      if (!samePlane && !loftPlanesUsable(loftSketches, activePlaneFeatures)) {
        errors[feature.id] =
          "Loft sketches must share one plane, or sit on distinct parallel planes (e.g. offset reference planes)";
        continue;
      }

      try {
        const solid = buildLoftSolid(loftSketches, feature);
        if (!solid) {
          errors[feature.id] = "Each sketch needs a closed profile to loft between";
          continue;
        }

        featureSolids.set(feature.id, { solid, operation: "join" });
        current = applyOperation(current, solid, "join");
      } catch (error) {
        errors[feature.id] = error instanceof Error ? error.message : "Loft failed";
      }
      continue;
    }

    if (feature.kind === "sweep" || feature.kind === "cut-sweep") {
      const [profileId, pathId] = feature.parents.filter((parent) => sketches[parent]);
      if (!profileId || !pathId) {
        errors[feature.id] = "Select a profile sketch and a path sketch (with a spline or construction line) to sweep";
        continue;
      }

      try {
        const solid = buildSweepSolid(sketches[profileId], sketches[pathId], feature.id);
        if (!solid) {
          errors[feature.id] = "The profile needs a closed loop and the path sketch needs a spline or construction line";
          continue;
        }

        const operation: BooleanOperation = feature.parameters.operation ?? (feature.kind === "cut-sweep" ? "cut" : "join");
        featureSolids.set(feature.id, { solid, operation });
        if (operation !== "join" && !current) {
          errors[feature.id] = "Nothing to cut: add a boss feature first";
          continue;
        }
        current = applyOperation(current, solid, operation);
      } catch (error) {
        errors[feature.id] = error instanceof Error ? error.message : "Sweep failed";
      }
      continue;
    }

    const isRibKind = feature.kind === "rib";

    if (!isExtrudeKind && !isRevolveKind && !isHoleKind && !isRibKind) continue;

    const sketchId = feature.parents.find((parent) => sketches[parent]);
    if (!sketchId) {
      errors[feature.id] = "No sketch selected for this feature";
      continue;
    }

    const sketch = sketches[sketchId];

    try {
      // Falls back to the feature's own kind for a document/undo-history entry saved
      // before `operation` existed — the cut-* kinds always meant "cut" and the boss
      // kinds always meant "join", so an absent value still resolves to what it already
      // was rather than silently changing behaviour on old documents. A hole always cuts
      // and a rib always joins; neither has a join/cut/intersect choice to begin with.
      const operation: BooleanOperation =
        feature.parameters.operation ??
        (isHoleKind || feature.kind === "cut-extrude" || feature.kind === "cut-revolve" ? "cut" : "join");
      const extentOn = (plane: Plane) =>
        resolveExtent(feature, plane, current, operation, isHoleKind ? "through-all" : "blind");
      const solid = isRevolveKind
        ? buildRevolveSolid(sketch, feature)
        : isHoleKind
          ? buildHoleSolid(sketch, feature, extentOn)
          : isRibKind
            ? buildRibSolid(sketch, feature, extentOn)
            : buildFeatureSolid(sketch, feature, extentOn);
      if (!solid) {
        errors[feature.id] = isRevolveKind
          ? "The sketch has no closed profile to revolve"
          : isHoleKind
            ? "Place at least one point in the sketch to mark a hole centre"
            : isRibKind
              ? "Draw a single line in the sketch to mark the rib's path"
              : "The sketch has no closed profile to extrude";
        continue;
      }

      featureSolids.set(feature.id, { solid, operation });
      if (operation !== "join" && !current) {
        errors[feature.id] =
          operation === "cut" ? "Nothing to cut: add a boss feature first" : "Nothing to intersect: add a boss feature first";
        continue;
      }
      current = applyOperation(current, solid, operation);
    } catch (error) {
      errors[feature.id] = error instanceof Error ? error.message : "Rebuild failed";
    }
  }

  // The last feature's checkpoint: the top-of-loop recorder fires only when a *next*
  // iteration begins, which never happens for the final feature.
  if (evaluated.length > 0 && evaluated.length - 1 >= start) {
    recordCheckpoint(evaluated.length - 1);
  }

  // Swap in the new chain, releasing exactly the kernel objects the old chain owned that
  // the new one does not — the old final solid included, when no kept checkpoint still
  // holds it. This is the single place checkpoint shapes are deleted; `replaceCurrentShape`
  // only assigns, because every previous final is either kept here or released here.
  // Skipped entirely for a non-persisted preview: its own `newChain`/`current` must never
  // become the confirmed chain's state, and nothing it built is reachable from the real
  // chain, so there is nothing of its own to evict either — see this function's own doc
  // comment on `persist`.
  if (persist) {
    const doomed = planCheckpointEviction(checkpoints, newChain, currentShape, current);
    checkpoints = newChain;
    for (const shape of doomed) {
      try {
        (shape as unknown as { delete?: () => void }).delete?.();
      } catch {
        // A shape already released by the kernel is not worth failing a rebuild over.
      }
    }
  }

  const moved = planeFrames.size > 0 ? { planeFrames: Object.fromEntries(planeFrames) } : {};
  if (!current) {
    if (persist) replaceCurrentShape(null);
    return { mesh: null, errors, ...moved };
  }

  const shape = current as unknown as {
    mesh: (options?: { tolerance?: number; angularTolerance?: number }) => {
      vertices: number[];
      triangles: number[];
      normals: number[];
      faceGroups: { start: number; count: number; faceId: number }[];
    };
    meshEdges: (options?: { keepMesh?: boolean }) => {
      lines: number[];
      edgeGroups: { start: number; count: number; edgeId: number }[];
    };
  };

  const triangulated = shape.mesh({ tolerance: 0.05, angularTolerance: 20 });
  const wireframe = shape.meshEdges();

  if (persist) replaceCurrentShape(current);

  const body = current;
  const { faces, edgeByHash } = topologyOf(body);
  const faceIndexByHash = new Map(faces.map((face, index) => [face.hashCode, index]));

  return {
    ...moved,
    ...(!persist && { solid: body }),
    mesh: {
      positions: Float32Array.from(triangulated.vertices),
      normals: Float32Array.from(triangulated.normals),
      indices: Uint32Array.from(triangulated.triangles),
      edges: Float32Array.from(wireframe.lines),
      // Re-keyed 0, 1, 2, ... in `shape.faces` order rather than trusting the raw OpenCascade
      // hash straight through: a hash is a fine unique key but a confusing one to show a user
      // ("Face 3821490102"), and small sequential ids are cheap to assign here since
      // `faceGroups` is already in that same face order.
      faceGroups: triangulated.faceGroups.map((group, index) => {
        const faceIndex = faceIndexByHash.get(group.faceId);
        const face = faceIndex === undefined ? undefined : faces[faceIndex];
        return {
          start: group.start,
          count: group.count,
          id: index,
          ...(face && {
            type: face.geomType,
            ...faceLabel(body, faceIndex!),
            axis: faceAxis(face) ?? undefined,
          }),
        };
      }),
      // Re-keyed the same way `faceGroups` is, for the same reason — a small sequential id
      // is friendlier and more stable-looking than OpenCascade's raw edge hash, even though
      // neither is stable across a rebuild that changes the body's topology.
      edgeGroups: wireframe.edgeGroups.map((group, index) => {
        const edge = edgeByHash.get(group.edgeId)?.edge;
        return {
          start: group.start,
          count: group.count,
          id: index,
          ...(edge && {
            type: edge.geomType,
            ...edgeLabel(body, group.edgeId),
            axis: edgeAxis(edge) ?? undefined,
          }),
        };
      }),
    },
    errors,
  };
}
