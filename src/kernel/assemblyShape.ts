import { cast, getOC, iterTopo, measureArea, measureVolume, type Shape3D } from "replicad";
import { Box3 } from "three";

import type { PlacedPart } from "@/assembly/parts";
import { transformToMatrix } from "@/assembly/transforms";

import { partOf } from "./componentLoader";
import { NoGeometryError, nameStepAssembly, type ExportFormat } from "./io";
import { initKernel } from "./occ";

/** Exact-geometry work on a whole assembly: joining, exporting and checking for overlaps. */

/** An assembly put together, as one shape and as the parts it was made of. */
export interface AssembledModel {
  shape: Shape3D;
  parts: readonly PlacedPart[];
}

type OcShape = Parameters<typeof cast>[0];

/** The part's shape at its place in the assembly. Only the placement is new; the geometry
 * itself stays shared, which is what lets STEP write a repeated part just once. */
function placedShape({ mesh, transform, name }: PlacedPart): OcShape {
  const part = partOf(mesh);
  if (!part) throw new Error(`${name} has no solid geometry`);
  const whole = (part.solid as unknown as { wrapped: OcShape }).wrapped;
  // Booleans often leave a single solid wrapped in a compound, which STEP would write as an
  // assembly of its own.
  const solids = [...iterTopo(whole, "solid")];
  const shape = solids.length === 1 ? solids[0]! : whole;

  const oc = getOC();
  // Column-major in three.js, row by row here.
  const m = transformToMatrix(transform).elements;
  const move = new oc.gp_Trsf_1();
  move.SetValues(m[0]!, m[4]!, m[8]!, m[12]!, m[1]!, m[5]!, m[9]!, m[13]!, m[2]!, m[6]!, m[10]!, m[14]!);
  const location = new oc.TopLoc_Location_2(move);
  const placed = shape.Moved(location, false);
  location.delete();
  move.delete();
  return placed;
}

/** All parts in one compound, each still a separate body. The kernel must be running. */
export function assembleShape(parts: readonly PlacedPart[]): Shape3D {
  if (parts.length === 0) throw new NoGeometryError();
  const oc = getOC();
  const builder = new oc.TopoDS_Builder();
  const compound = new oc.TopoDS_Compound();
  builder.MakeCompound(compound);
  for (const part of parts) {
    const placed = placedShape(part);
    builder.Add(compound, placed);
    placed.delete();
  }
  builder.delete();
  return cast(compound) as Shape3D;
}

export async function exportAssembly(format: ExportFormat, name: string, parts: readonly PlacedPart[]): Promise<Blob> {
  await initKernel();
  const shape = assembleShape(parts);
  try {
    if (format !== "step") {
      return shape.blobSTL({ binary: format === "stl-binary", tolerance: 0.01, angularTolerance: 15 });
    }
    const blob = structuredStep(shape);
    return new Blob([nameStepAssembly(await blob.text(), name, namesFor(parts))], {
      type: blob.type || "application/step",
    });
  } finally {
    shape.delete();
  }
}

/** The writer decides by itself whether a compound is an assembly, and flattens one that has a
 * single component; asked explicitly, it always keeps the structure. */
function structuredStep(shape: Shape3D): Blob {
  const settings = getOC().Interface_Static;
  const [ALWAYS, AUTO] = [1, 2];
  settings.SetIVal("write.step.assembly", ALWAYS);
  try {
    return shape.blobSTEP();
  } finally {
    settings.SetIVal("write.step.assembly", AUTO);
  }
}

/** Two different parts may share a file name; importers that go by name must not merge them. */
function namesFor(parts: readonly PlacedPart[]): { component: string; part: string }[] {
  const nameOf = new Map<PlacedPart["mesh"], string>();
  const taken = new Set<string>();
  return parts.map(({ mesh, name, partName }) => {
    let part = nameOf.get(mesh);
    if (!part) {
      part = partName;
      for (let n = 2; taken.has(part); n += 1) part = `${partName} (${n})`;
      taken.add(part);
      nameOf.set(mesh, part);
    }
    return { component: name, part };
  });
}

export interface Overlap {
  /** Shared volume in mm³. */
  volume: number;
  /** Triangles of the shared volume, in the assembly's coordinates. */
  positions: Float32Array;
  indices: Uint32Array;
}

/** Bodies that merely touch can leave a sliver of rounding error; anything thinner than
 * this (mm) counts as contact, not overlap. */
const CONTACT_THICKNESS = 1e-4;

export function boundsOf({ mesh, transform }: PlacedPart): Box3 {
  return new Box3().setFromArray(mesh.positions).applyMatrix4(transformToMatrix(transform));
}

/** The volume two parts share, or null when they are apart or only touch. */
export function overlapOf(a: PlacedPart, b: PlacedPart): Overlap | null {
  const [first, second] = [cast(placedShape(a)) as Shape3D, cast(placedShape(b)) as Shape3D];
  let common: Shape3D | null = null;
  try {
    common = first.intersect(second);
    if ([...iterTopo((common as unknown as { wrapped: OcShape }).wrapped, "solid")].length === 0) return null;
    const volume = measureVolume(common);
    if (2 * volume <= CONTACT_THICKNESS * measureArea(common)) return null;
    const { vertices, triangles } = common.mesh({ tolerance: 0.05, angularTolerance: 20 });
    return { volume, positions: Float32Array.from(vertices), indices: Uint32Array.from(triangles) };
  } finally {
    common?.delete();
    first.delete();
    second.delete();
  }
}
