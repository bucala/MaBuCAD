import { drawProjection, FaceFinder, makeBaseBox, ProjectionCamera } from "replicad";
import type { AnyShape, Face, PlaneName, Wire } from "replicad";

import { transformToMatrix } from "@/assembly/transforms";
import { resolveTapDrill } from "@/data/holeResolution";
import type { TappedStandardId } from "@/data/holeStandards";
import type { Sketch } from "@/sketch/types";
import type {
  CadDocument,
  DrawingHoleCalloutMetadata,
  DrawingHoleTargetData,
  DrawingItemMap,
  DrawingPlaces,
  ScreenAxis,
  StandardProjectionKind,
} from "@/types/document";

import type { AssembledModel } from "./assemblyShape";
import { partOf } from "./componentLoader";
import { fitCircle } from "./drawingGeometry";
import { buildItemMap } from "./itemMap";
import { initKernel } from "./occ";
import { getCurrentShape, rebuildDocumentSync, type Solid } from "./rebuild";
import { sectionAxes, viewAxes, type SectionCut, type ViewAxes } from "./viewAxes";
import { buildPlaces, type PlacedSolid } from "./viewPlaces";

/** One projected view's geometry, in the part's own millimetre space, shifted to land at
 * (0, 0) — see `projectOne`'s own doc comment for why — with `originX`/`originY`
 * preserving the shift so a view's own local coordinates can still be mapped back to the
 * part's real world space, which is how a section line becomes a cutting plane. */
export interface ProjectedGeometry {
  visiblePaths: string[];
  hiddenPaths: string[];
  width: number;
  height: number;
  originX: number;
  originY: number;
  /** ISO 6410's own thin, 3/4-broken circle at the thread's major diameter, drawn around
   * whichever of `visiblePaths`/`hiddenPaths` circle turns out to be a tapped hole's own
   * minor-diameter (tap drill) circle — see `threadOverlaysFor`'s own doc comment for how
   * that match is made. Absent/empty when the part has no tapped holes, or none of them
   * happen to be viewed straight down their own axis. */
  threadPaths?: string[];
  /** Hole Wizard circles found in this view, with enough structured metadata for the
   * drawing's Hole Callout tool to write a standards-aware note from one pick. */
  holeTargets?: DrawingHoleTargetData[];
  /** Where each component is seen, for a view of an assembly. */
  itemMap?: DrawingItemMap;
  /** What annotations can hold on to; absent when there are no named faces to tell it by. */
  places?: DrawingPlaces;
}

export type ProjectedViews = Record<StandardProjectionKind, ProjectedGeometry>;

/** The screen axis an auxiliary camera is tilted around — the same axis concept
 * `ScreenAxis` (`types/document.ts`) persists for section/broken metadata. */
export type AuxiliaryTiltAxis = ScreenAxis;

/** Guards against a degenerate view (an empty/near-planar projection) collapsing to a
 * zero-size bounding box, which would make an SVG `viewBox` invalid. */
const MIN_VIEW_SIZE = 1;

/** Replicad's own named planes belong to a Z-up world, so every camera is made from axes.
 * Not at module scope: it is WASM-backed, and the kernel loads later. */
const cameraFor = ({ xAxis, direction }: Pick<ViewAxes, "xAxis" | "direction">) => new ProjectionCamera([0, 0, 0], direction, xAxis);

/** `Drawing.toSVGPaths()` returns a flat `string[]` for a single blueprint but a nested
 * `string[][]` once a projection has more than one disjoint loop (e.g. a part with a
 * through-hole) — flattened here so `DrawingViewData` can stay a plain `string[]`. */
function flattenPaths(paths: string[] | string[][]): string[] {
  return paths.flatMap((path) => (Array.isArray(path) ? path : [path]));
}

/** What the views are drawn from: one shape, and the bodies in it by name. */
interface DrawnModel {
  shape: AnyShape;
  parts?: AssembledModel["parts"];
  bodies?: readonly PlacedSolid[];
}

/**
 * Projects one view and normalises it into the shape used by `types/document.ts`'s
 * `DrawingViewData`.
 *
 * `drawProjection` returns visible and hidden edges as separate `Drawing`s in whatever
 * coordinate space the projection camera happens to produce — not necessarily anywhere
 * near the origin. Translating both by their combined bounding box's own minimum corner
 * before extracting SVG paths means `DrawingSheet.tsx` can give every view a plain
 * `0 0 width height` viewBox rather than also having to carry that offset around; the
 * subtracted corner is returned as `originX`/`originY` for the one thing that does still
 * need it — mapping a click on the view back to the part's real world space.
 */
function projectOne(
  { shape, parts, bodies }: DrawnModel,
  axes: ViewAxes,
): ProjectedGeometry {
  const { visible, hidden } = drawProjection(shape, cameraFor(axes));

  const box = visible.boundingBox;
  box.add(hidden.boundingBox);
  const [[minX, minY], [maxX, maxY]] = box.bounds;
  const width = Math.max(maxX - minX, MIN_VIEW_SIZE);
  const height = Math.max(maxY - minY, MIN_VIEW_SIZE);

  return {
    visiblePaths: flattenPaths(visible.translate(-minX, -minY).toSVGPaths()),
    hiddenPaths: flattenPaths(hidden.translate(-minX, -minY).toSVGPaths()),
    width,
    height,
    originX: minX,
    originY: minY,
    itemMap: parts && buildItemMap(parts, axes, { originX: minX, originY: minY, width, height }),
    places: bodies && buildPlaces(bodies, axes, { originX: minX, originY: minY }),
  };
}

/**
 * Builds a supplementary/auxiliary camera by tilting a standard orthographic camera around
 * one of its screen axes. This deliberately uses a bounded angle rather than pretending the
 * browser can pick an arbitrary B-Rep face: the source view's own direction is
 * the stable reference, and the resulting view is still a real kernel projection.
 */
export function auxiliaryAxes(source: ViewAxes, tiltAxis: AuxiliaryTiltAxis, angle: number): ViewAxes {
  const base = cameraFor(source);
  const axis = (tiltAxis === "horizontal" ? base.xAxis : base.yAxis).toTuple();
  const tilted = (["xAxis", "yAxis", "direction"] as const).map((name) =>
    base[name].rotate(angle, [0, 0, 0], axis).toTuple(),
  );
  return { xAxis: tilted[0]!, yAxis: tilted[1]!, direction: tilted[2]! };
}

/**
 * Headlessly rebuilds a referenced part's document into its kernel shape — shared by
 * every projection flow below (the four standard views, and a section cut). Not a
 * live/continuously-synced background document: a Drawing's views are a cache
 * (`DrawingViewData`'s own doc comment) refreshed on demand by "Update View"/a section's
 * own recompute, the same "can go out of date" relationship a SolidWorks drawing has with
 * its referenced part. The rebuild and projection run in one turn after kernel startup.
 *
 * An assembly has no features to rebuild; its parts arrive already put together in
 * `assembled`, which every projection below passes on here.
 *
 * Returns `null` when the referenced document has no built geometry (an empty part, or
 * one that fails to build at all).
 */
function rebuildPartShape(
  document: CadDocument,
  sketches: Record<string, Sketch>,
  assembled?: AssembledModel,
): (DrawnModel & { errors: Record<string, string> }) | null {
  if (assembled) {
    const bodies = assembled.parts.flatMap(({ mesh, componentId, transform }) => {
      const solid = partOf(mesh)?.solid;
      return solid ? [{ solid, component: componentId, matrix: transformToMatrix(transform) }] : [];
    });
    return { ...assembled, bodies: bodies.length > 0 ? bodies : undefined, errors: {} };
  }
  const built = document.features.slice(0, document.rollbackIndex);
  const result = rebuildDocumentSync(built, sketches);
  const shape = getCurrentShape();
  if (!result.mesh || !shape) return null;
  return { shape: shape as unknown as AnyShape, bodies: [{ solid: shape as Solid }], errors: result.errors };
}

/** One Hole Wizard feature reduced to what view projection needs: the radius the kernel
 * actually cuts (what the projected circle will measure), the cosmetic thread's major
 * radius when tapped, and the structured callout metadata the drawing stores per target. */
interface HoleProjectionSource {
  sourceFeatureId: string;
  cutRadius: number;
  threadMajorRadius?: number;
  metadata: DrawingHoleCalloutMetadata;
}

function stripThreadClass(designation: string): string {
  return designation.replace(/\s*\([^)]*\)\s*$/, "");
}

function threadClassFromDisplay(designation: string | undefined): string | undefined {
  return designation?.match(/\(([^)]+)\)\s*$/)?.[1];
}

/** Every Hole Wizard feature actually built in `document` (suppressed/rolled-back ones
 * excluded, matching the Hole Table's own "the rollback bar is the truth" convention),
 * reduced to one projection source per feature. A feature's multiple placement points all
 * share this metadata; the per-circle distinction is made later from the projected paths. */
function holeProjectionSources(document: CadDocument): HoleProjectionSource[] {
  const sources: HoleProjectionSource[] = [];

  for (const feature of document.features.slice(0, document.rollbackIndex)) {
    if (feature.kind !== "hole" || feature.suppressed) continue;

    const parameters = feature.parameters;
    const cutRadius = parameters.radius ?? 3;
    if (!Number.isFinite(cutRadius) || cutRadius <= 0) continue;

    const isTapped = parameters.holeType === "tapped" || parameters.holeType === "taper-tapped";
    const tappedEntry =
      isTapped && parameters.holeStandard && parameters.holeSize
        ? resolveTapDrill(parameters.holeStandard as TappedStandardId, parameters.holeSize)
        : undefined;
    const rawDesignation = tappedEntry?.designation ?? parameters.holeSize ?? parameters.threadDesignation;
    const designation = rawDesignation ? stripThreadClass(rawDesignation) : undefined;

    sources.push({
      sourceFeatureId: feature.id,
      cutRadius,
      threadMajorRadius: tappedEntry ? tappedEntry.nominalSize / 2 : undefined,
      metadata: {
        sourceFeatureId: feature.id,
        holeType: parameters.holeType ?? "simple",
        diameter: cutRadius * 2,
        holeDepth: Math.abs(parameters.depth ?? 10),
        endCondition: parameters.endCondition ?? "through-all",
        designation,
        holeStandard: parameters.holeStandard,
        holeSize: parameters.holeSize,
        holeFit: parameters.holeFit,
        threadClass: tappedEntry?.internalClass ?? threadClassFromDisplay(parameters.threadDesignation),
        threadDirection: parameters.threadDirection,
        fullDepthThread: parameters.fullDepthThread,
        threadDepth: parameters.threadDepth,
        seatType: parameters.seatType,
        seatDiameter: parameters.seatDiameter,
        seatDepthOrAngle: parameters.seatDepthOrAngle,
      },
    });
  }

  return sources;
}

/** ISO 6410's own thread-major-diameter symbol: a thin circle broken over a 90° gap (the
 * standard requires a visible break somewhere so it reads as "the thread crest," not a
 * second real edge; it doesn't mandate exactly where, so a fixed gap in the upper-right
 * reads consistently across every thread this app draws). */
const THREAD_ARC_GAP_DEGREES = 90;

function threadArcPath(cx: number, cy: number, r: number): string {
  const startDeg = 45;
  const sweepDeg = 360 - THREAD_ARC_GAP_DEGREES;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const startX = cx + r * Math.cos(toRad(startDeg));
  const startY = cy + r * Math.sin(toRad(startDeg));
  const endX = cx + r * Math.cos(toRad(startDeg + sweepDeg));
  const endY = cy + r * Math.sin(toRad(startDeg + sweepDeg));
  const largeArcFlag = sweepDeg > 180 ? 1 : 0;
  return `M ${startX} ${startY} A ${r} ${r} 0 ${largeArcFlag} 1 ${endX} ${endY}`;
}

function nearestHoleSource(circleRadius: number, sources: HoleProjectionSource[]): HoleProjectionSource | null {
  let best: HoleProjectionSource | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const source of sources) {
    const tolerance = Math.max(source.cutRadius * 0.05, 0.05);
    const delta = Math.abs(circleRadius - source.cutRadius);
    if (delta < tolerance && delta < bestDelta) {
      best = source;
      bestDelta = delta;
    }
  }
  return best;
}

interface HoleProjectionDecoration {
  threadPaths: string[];
  holeTargets: DrawingHoleTargetData[];
}

/**
 * One pass over `geometry`'s cached paths produces both Hole Wizard decorations: the
 * pickable callout targets for every hole that projects as a circle, and ISO 6410's
 * major-diameter arc for whichever of those circles is a tapped hole's drilled minor
 * diameter. Both consumers need exactly the same expensive `fitCircle` parse, so they
 * share it rather than scanning the view twice.
 *
 * Matching is deliberately geometric rather than feature-order-based: a circle is only a
 * hole target in views where it projects as a circle (straight down its own axis), and
 * duplicate visible/hidden loops for the same physical edge collapse to one target. Two
 * distinct hole features with identical radii remain geometrically ambiguous; the
 * closest/earliest source wins, with the saved callout still carrying its full snapshot.
 */
function holeDecorationsFor(
  geometry: { visiblePaths: string[]; hiddenPaths: string[] },
  sources: HoleProjectionSource[],
  viewName: string,
): HoleProjectionDecoration {
  const decoration: HoleProjectionDecoration = { threadPaths: [], holeTargets: [] };
  if (sources.length === 0) return decoration;

  const seenTargets = new Set<string>();
  const seenThreads = new Set<string>();
  for (const d of [...geometry.visiblePaths, ...geometry.hiddenPaths]) {
    const circle = fitCircle(d);
    if (!circle) continue;
    const source = nearestHoleSource(circle.r, sources);
    if (!source) continue;

    const targetKey = [circle.cx, circle.cy, circle.r].map((value) => value.toFixed(4)).join("|");
    if (!seenTargets.has(targetKey)) {
      seenTargets.add(targetKey);
      decoration.holeTargets.push({
        id: `${viewName}-${source.sourceFeatureId}-${decoration.holeTargets.length}`,
        cx: circle.cx,
        cy: circle.cy,
        radius: circle.r,
        metadata: source.metadata,
      });
    }

    if (!source.threadMajorRadius) continue;
    const threadKey = [circle.cx, circle.cy, source.threadMajorRadius].map((value) => value.toFixed(4)).join("|");
    if (seenThreads.has(threadKey)) continue;
    seenThreads.add(threadKey);
    decoration.threadPaths.push(threadArcPath(circle.cx, circle.cy, source.threadMajorRadius));
  }

  return decoration;
}

/** Every standard view of a sheet whose main view shows the model from `main`. */
export async function rebuildAndProjectPart(
  document: CadDocument,
  sketches: Record<string, Sketch>,
  assembled?: AssembledModel,
  main: StandardProjectionKind = "front",
): Promise<{ views: ProjectedViews; errors: Record<string, string> } | null> {
  await initKernel();
  const built = rebuildPartShape(document, sketches, assembled);
  if (!built) return null;

  // All six axis-aligned directions plus Isometric are projected every time, not just
  // whichever four the sheet currently shows — a Projected View (or a projection-method
  // toggle re-laying out an existing set) needs any of the six's own geometry on demand,
  // and re-running the WASM-backed `drawProjection` call seven times instead of four is
  // cheap next to the boolean-cut work a Section view already redoes on every recompute.
  const views: ProjectedViews = {
    front: projectOne(built, viewAxes("front", main)),
    top: projectOne(built, viewAxes("top", main)),
    bottom: projectOne(built, viewAxes("bottom", main)),
    left: projectOne(built, viewAxes("left", main)),
    right: projectOne(built, viewAxes("right", main)),
    back: projectOne(built, viewAxes("back", main)),
    iso: projectOne(built, viewAxes("iso", main)),
  };

  const holeSources = holeProjectionSources(document);
  if (holeSources.length > 0) {
    for (const key of Object.keys(views) as StandardProjectionKind[]) {
      const decoration = holeDecorationsFor(views[key], holeSources, key);
      views[key] = {
        ...views[key],
        threadPaths: decoration.threadPaths,
        holeTargets: decoration.holeTargets,
      };
    }
  }

  return { views, errors: built.errors };
}

/** Projects along any directions, without what makes them views of a drawing. */
export async function rebuildAndProjectAlong(
  document: CadDocument,
  sketches: Record<string, Sketch>,
  directions: readonly Pick<ViewAxes, "xAxis" | "direction">[],
  assembled?: AssembledModel,
): Promise<ProjectedGeometry[] | null> {
  await initKernel();
  const built = rebuildPartShape(document, sketches, assembled);
  if (!built) return null;
  return directions.map((direction) => {
    const camera = cameraFor(direction);
    const axes = { ...direction, yAxis: camera.yAxis.toTuple() };
    return projectOne({ shape: built.shape }, axes);
  });
}

/** Rebuilds and projects one auxiliary view. Kept separate from the seven standard-view
 * batch because the command creates only one supplementary direction at a time. */
export async function rebuildAndProjectAuxiliary(
  document: CadDocument,
  sketches: Record<string, Sketch>,
  source: ViewAxes,
  tiltAxis: AuxiliaryTiltAxis,
  angle: number,
  assembled?: AssembledModel,
): Promise<ProjectedGeometry | null> {
  await initKernel();
  const built = rebuildPartShape(document, sketches, assembled);
  if (!built) return null;

  const geometry = projectOne(built, auxiliaryAxes(source, tiltAxis, angle));
  const sources = holeProjectionSources(document);
  if (sources.length === 0) return geometry;

  const decoration = holeDecorationsFor(geometry, sources, "auxiliary");
  return {
    ...geometry,
    threadPaths: decoration.threadPaths,
    holeTargets: decoration.holeTargets,
  };
}

function asCuttable(shape: unknown) {
  return shape as unknown as {
    translate: (vector: [number, number, number]) => unknown;
    rotate: (angle: number, position: [number, number, number], direction: [number, number, number]) => unknown;
  };
}

/**
 * A solid cube big enough to swallow the shape being cut, positioned so cutting it away
 * removes everything on one side of the world-space plane `axis = offset` —
 * `makeBaseBox`'s own Z extent runs from 0 to its length (not centred, unlike its X/Y), so
 * a box already built along Z only needs a translate to land its `z = 0` face exactly on
 * the cutting plane; for X or Y a 90° rotation first re-points that same asymmetric face
 * along the axis actually being cut.
 *
 * `size` is deliberately *not* the fixed `HALF_SPACE_SIZE` constant applied directly —
 * OpenCascade's boolean ops and the `FaceFinder.inPlane` lookup that finds the cut face
 * afterward both lose numerical precision when the cutting tool is many orders of
 * magnitude bigger than the shape it's cutting (a 100-metre box slicing a 50 mm part), so
 * callers instead pass a size scaled to the actual shape (see `cutAndProjectSection`).
 */
function halfSpaceBox(axis: "x" | "y" | "z", offset: number, keepPositiveSide: boolean, size: number) {
  let box = asCuttable(makeBaseBox(size, size, size));
  if (axis === "x") box = asCuttable(box.rotate(90, [0, 0, 0], [0, 1, 0]));
  else if (axis === "y") box = asCuttable(box.rotate(-90, [0, 0, 0], [1, 0, 0]));

  // Removes the negative side by default (box covers [offset - size, offset]); removing
  // the positive side instead just starts that same box at the plane rather than ending
  // there (box covers [offset, offset + size]).
  const shift = keepPositiveSide ? offset - size : offset;
  const translation: [number, number, number] =
    axis === "x" ? [shift, 0, 0] : axis === "y" ? [0, shift, 0] : [0, 0, shift];

  return box.translate(translation);
}

/** The plane a `FaceFinder.inPlane` needs to find the newly exposed cut face(s) — the
 * plane whose normal is the axis being cut. "ZX" rather than "XZ", whose normal is -Y: the
 * offset is measured along it. */
const AXIS_PLANE: Record<"x" | "y" | "z", PlaneName> = { x: "YZ", y: "ZX", z: "XY" };

export interface SectionGeometry extends ProjectedGeometry {
  /** SVG path `d` strings for the newly exposed cut face(s)' own outline — fill these with
   * a hatch pattern (`DrawingSheet.tsx`'s `<pattern>` fill) per ISO 128-3. Empty when the
   * cutting plane happened to miss the solid's interior entirely (a cut past its bounds). */
  hatchPaths: string[];
}

/**
 * Cuts `shape` with a world-space half-space and projects what remains — from a camera
 * chosen to look straight at the cut (`sectionAxes`), with the newly exposed face(s)'
 * own outline additionally traced for hatching. Faces are found via `FaceFinder().inPlane`
 * on the *cut* solid (only the boolean cut itself creates them, so this always runs after
 * `cut`), each re-projected from the same camera and folded into the same `minX`/`minY`
 * origin the main geometry uses, so hatch paths land exactly where the outline they fill
 * says they should.
 */
/** Points sampled along a hatch face's wire outline — a Wire is `_1DShape` too (a
 * `BRepAdaptor_CompCurve` treating every edge in it as one continuous curve), so
 * `pointAt(t)` alone walks the whole loop in the right order without touching individual
 * edges' own orientation. Coarse enough for a fill outline, fine enough that filleted
 * corners still read as curves rather than facets. */
const HATCH_WIRE_SAMPLES = 48;

/** Projects one closed wire to a 2D SVG subpath ("M...Z") using the same camera
 * `drawProjection` gets (`cameraFor`'s all sit at the world origin, so `point · axis` alone matches its real projector with no extra
 * offset math needed) — kept in the same `minX`/`minY`-shifted origin as the view's own
 * visible/hidden edges so the fill lands exactly under the outline it belongs to. */
function projectWireOutline(wire: Wire, camera: ProjectionCamera, minX: number, minY: number): string {
  const segments: string[] = [];
  for (let i = 0; i <= HATCH_WIRE_SAMPLES; i += 1) {
    const point = wire.pointAt(i / HATCH_WIRE_SAMPLES);
    const x = point.dot(camera.xAxis) - minX;
    const y = point.dot(camera.yAxis) - minY;
    // Y down, like the paths `toSVGPaths` makes of the outline.
    segments.push(`${i === 0 ? "M" : "L"} ${x} ${-y}`);
  }
  return `${segments.join(" ")} Z`;
}

/** One face's full hatch fill outline: its outer boundary plus every inner wire (a hole
 * punched through the cut cross-section) as additional subpaths in the same `d` string,
 * relying on the `fillRule="evenodd"` the caller renders this with to cut them out. */
function faceHatchPath(face: Face, camera: ProjectionCamera, minX: number, minY: number): string {
  // `Face#outerWire()`/`#innerWires()` each delete the face they're called on (replicad's
  // own GC-scoping convention) — `outerWire()` runs on a throwaway `clone()` so the real
  // `face` survives to have `innerWires()` (which deletes it for real) called last.
  const outer = projectWireOutline(face.clone().outerWire(), camera, minX, minY);
  const inner = face.innerWires().map((wire) => projectWireOutline(wire, camera, minX, minY));
  return [outer, ...inner].join(" ");
}

function cutAndProjectSection(
  { shape, parts, bodies }: DrawnModel,
  source: ViewAxes,
  cut: SectionCut,
): SectionGeometry {
  const { axis, offset, keepPositiveSide } = cut;
  // 10x the shape's own largest dimension (plus a flat margin) safely clears it from every
  // direction without the precision loss `halfSpaceBox`'s own doc comment describes.
  const partBounds = shape.boundingBox;
  const toolSize = Math.max(partBounds.width, partBounds.height, partBounds.depth) * 10 + 100;

  const tool = halfSpaceBox(axis, offset, keepPositiveSide, toolSize);
  const cutShape = (shape as unknown as { cut: (tool: unknown) => AnyShape }).cut(tool);
  const axes = sectionAxes(source, cut);
  const camera = cameraFor(axes);

  const { visible, hidden } = drawProjection(cutShape, camera);
  const box = visible.boundingBox;
  box.add(hidden.boundingBox);
  const [[minX, minY], [maxX, maxY]] = box.bounds;
  const width = Math.max(maxX - minX, MIN_VIEW_SIZE);
  const height = Math.max(maxY - minY, MIN_VIEW_SIZE);

  // Hatching is a finishing touch on top of a geometrically complete section view (the
  // solid really is cut, and its real edges already render above), so a failure tracing
  // the cut face(s) for fill — an edge case in the underlying OpenCascade binding, not
  // anything this app's own code gets to control — degrades to an unhatched-but-otherwise-
  // correct section rather than losing the section view entirely.
  let hatchPaths: string[] = [];
  try {
    const hatchFaces = new FaceFinder().inPlane(AXIS_PLANE[axis], offset).find(cutShape);
    hatchPaths = hatchFaces.map((face) => faceHatchPath(face, camera, minX, minY));
  } catch {
    hatchPaths = [];
  }

  return {
    visiblePaths: flattenPaths(visible.translate(-minX, -minY).toSVGPaths()),
    hiddenPaths: flattenPaths(hidden.translate(-minX, -minY).toSVGPaths()),
    width,
    height,
    originX: minX,
    originY: minY,
    hatchPaths,
    itemMap: parts && buildItemMap(parts, axes, { originX: minX, originY: minY, width, height }, cut),
    places: bodies && buildPlaces(bodies, axes, { originX: minX, originY: minY }, cut),
  };
}

export async function rebuildAndProjectSection(
  document: CadDocument,
  sketches: Record<string, Sketch>,
  source: ViewAxes,
  cut: SectionCut,
  assembled?: AssembledModel,
): Promise<SectionGeometry | null> {
  await initKernel();
  const built = rebuildPartShape(document, sketches, assembled);
  if (!built) return null;
  return cutAndProjectSection(built, source, cut);
}
