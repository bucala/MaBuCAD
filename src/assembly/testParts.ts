import { DOCUMENT_FORMAT_VERSION } from "@/io/documentValidation";
import { loadPartMesh } from "@/kernel/componentLoader";
import type { MeshData } from "@/kernel/rebuild";

/** Test-only: real part files for assembly specs. */

const empty = { constraints: [], dimensions: [] };
const base = { suppressed: false, isDefault: false };

function square(id: string, x: number, size: number) {
  const corners = [[x, 0], [x + size, 0], [x + size, size], [x, size]] as const;
  return {
    ...empty,
    id,
    planeId: "plane-front",
    points: corners.map(([px, py], i) => ({ id: `${id}-p${i}`, x: px, y: py })),
    entities: corners.map((_, i) => ({
      id: `${id}-l${i}`,
      kind: "line",
      start: `${id}-p${i}`,
      end: `${id}-p${(i + 1) % 4}`,
      construction: false,
    })),
  };
}

const circle = (id: string, radius: number) => ({
  ...empty,
  id,
  planeId: "plane-front",
  points: [{ id: `${id}-p`, x: 20, y: 20 }],
  entities: [{ id: `${id}-c`, kind: "circle", center: `${id}-p`, radius, construction: false }],
});

const extrude = (id: string, sketch: string, depth: number) => ({
  ...base,
  id,
  name: id,
  kind: "extrude",
  parents: [sketch],
  parameters: { depth, endCondition: "blind", operation: "join" },
});

function partText(features: object[], sketches: { id: string }[], material?: string): string {
  const all = material
    ? [{ ...base, id: "mat", name: material, kind: "material", isDefault: true, parents: [], parameters: {} }, ...features]
    : features;
  return JSON.stringify({
    formatVersion: DOCUMENT_FORMAT_VERSION,
    unitSystem: "MMGS",
    document: { id: "doc", name: "Plate", kind: "part", features: all, rollbackIndex: all.length },
    sketches: Object.fromEntries(sketches.map((sketch) => [sketch.id, sketch])),
  });
}

/** A 40×40 plate of the given height with a 10 mm bore through its middle at (20, 20). */
export function plateText(height: number, { bored = true, material }: { bored?: boolean; material?: string } = {}): string {
  const bore = {
    ...base,
    id: "bore",
    name: "bore",
    kind: "cut-extrude",
    parents: ["c"],
    suppressed: !bored,
    parameters: { depth: height, endCondition: "through-all", operation: "cut" },
  };
  return partText([extrude("body", "s", height), bore], [square("s", 0, 40), circle("c", 5)], material);
}

/** A pin on the same axis as the plate's bore. */
export const pinText = (radius: number, length: number) => partText([extrude("pin", "c", length)], [circle("c", radius)]);

/** One part made of two separate 10 mm cubes. */
export const twoCubesText = () =>
  partText([extrude("a", "s", 10), extrude("b", "t", 10)], [square("s", 0, 10), square("t", 30, 10)]);

export const loadText = async (text: string): Promise<MeshData> => (await loadPartMesh(text, "Test.mabucad")).mesh;
