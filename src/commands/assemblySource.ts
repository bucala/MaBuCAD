import { placeParts } from "@/assembly/parts";
import { solveAssembly, type MeshOf } from "@/assembly/mates";
import { readFileAtPath } from "@/io/files";
import { assembleShape, type AssembledModel } from "@/kernel/assemblyShape";
import { loadPartMesh } from "@/kernel/componentLoader";
import type { MeshData } from "@/kernel/rebuild";
import { sourceKeyOf, useAssemblyStore } from "@/state/assemblyStore";
import { useWorkspaceStore } from "@/state/workspaceStore";
import type { AssemblyComponent, AssemblyData, CadDocument } from "@/types/document";

/** Loads the parts of an assembly read from its file, for a Drawing that shows it. */

/** The component's part as some tab that has this assembly open already shows it. The only
 * way to it in the browser preview, where a file can't be read again by its path. */
function meshFromOpenTab(documentId: string, { id, source }: AssemblyComponent): MeshData | null {
  const { tabs } = useAssemblyStore.getState();
  for (const session of useWorkspaceStore.getState().sessions) {
    if (session.document.id !== documentId || session.kind !== "assembly") continue;
    const entry = tabs[session.id]?.[id];
    if (entry?.mesh && entry.sourceKey === sourceKeyOf(source)) return entry.mesh;
  }
  return null;
}

export async function loadAssemblyParts(document: CadDocument): Promise<MeshOf> {
  const meshes = new Map<string, MeshData>();
  const byPath = new Map<string, Promise<MeshData>>();
  for (const component of document.assembly?.components ?? []) {
    if (component.suppressed) continue;
    const { path, fileName } = component.source;
    let mesh: MeshData | null = null;
    if (path) {
      let loading = byPath.get(path);
      if (!loading) {
        loading = readFileAtPath(path)
          .then((data) => loadPartMesh(new TextDecoder().decode(data), fileName))
          .then((loaded) => loaded.mesh);
        byPath.set(path, loading);
      }
      // Moved, no longer readable or not a part: it counts as missing below.
      mesh = await loading.catch(() => null);
    }
    mesh ??= meshFromOpenTab(document.id, component);
    if (mesh) meshes.set(component.id, mesh);
  }
  return (id) => meshes.get(id);
}

/** The whole assembly put together, with its mates re-solved as opening it would do — a part
 * may have changed since the assembly was last saved. */
export function assembleModel(assembly: AssemblyData, meshOf: MeshOf): AssembledModel {
  const { missing } = placeParts(assembly, meshOf);
  if (missing.length > 0) {
    throw new Error(`the part files of ${missing.join(", ")} can't be read. Open the assembly and relink them`);
  }
  const { transforms } = solveAssembly(assembly, meshOf);
  const components = assembly.components.map((component) => ({
    ...component,
    transform: transforms.get(component.id) ?? component.transform,
  }));
  const { parts } = placeParts({ ...assembly, components }, meshOf);
  return { shape: assembleShape(parts), parts };
}
