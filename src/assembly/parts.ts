import type { MeshData } from "@/kernel/rebuild";
import { partBaseName } from "@/io/partFiles";
import type { AssemblyComponent, AssemblyData, ComponentTransform } from "@/types/document";

import type { MeshOf } from "./mates";

/** One component as the kernel needs it: which part, and where it stands. */
export interface PlacedPart {
  componentId: string;
  /** The component's own name, e.g. "Bracket<2>". */
  name: string;
  /** The part's name, shared by all its components. */
  partName: string;
  mesh: MeshData;
  transform: ComponentTransform;
}

/** Every component that takes part in the assembly, and the names of those not loaded. */
export function placeParts(assembly: AssemblyData, meshOf: MeshOf): { parts: PlacedPart[]; missing: string[] } {
  const parts: PlacedPart[] = [];
  const missing: string[] = [];
  for (const { id, name, source, transform, suppressed } of assembly.components) {
    if (suppressed) continue;
    const mesh = meshOf(id);
    if (mesh) parts.push({ componentId: id, name, partName: partBaseName(source.fileName), mesh, transform });
    else missing.push(name);
  }
  return { parts, missing };
}

export interface BomLine {
  partName: string;
  material: string | null;
  quantity: number;
  /** Every component that is a copy of this part. */
  componentIds: string[];
}

/** The assembly's parts list: one line per part file, in the order they were first inserted. */
export function billOfMaterials(
  components: readonly AssemblyComponent[],
  materialOf: (componentId: string) => string | null,
): BomLine[] {
  const lines = new Map<string, BomLine>();
  for (const { id, source, suppressed } of components) {
    if (suppressed) continue;
    const key = source.path ?? source.fileName;
    const line = lines.get(key);
    if (line) {
      line.quantity += 1;
      line.componentIds.push(id);
      line.material ??= materialOf(id);
    } else {
      lines.set(key, { partName: partBaseName(source.fileName), material: materialOf(id), quantity: 1, componentIds: [id] });
    }
  }
  return [...lines.values()];
}
