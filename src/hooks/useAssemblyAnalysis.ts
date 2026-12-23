import { useMemo } from "react";

import { analyseAssembly, type AssemblyAnalysis } from "@/assembly/mates";
import { useActiveComponentGeometry, type TabGeometry } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import type { AssemblyData } from "@/types/document";

const NOTHING: AssemblyAnalysis = { status: new Map(), freedom: new Map() };

/** The last answer: the tree, the mate list and the viewport all ask about the same state. */
let last: { assembly: AssemblyData; geometry: TabGeometry; analysis: AssemblyAnalysis } | null = null;

/** Which mates of the active Assembly hold, and how freely each component can still move. */
export function useAssemblyAnalysis(): AssemblyAnalysis {
  const assembly = useDocumentStore((state) => state.document.assembly);
  const geometry = useActiveComponentGeometry();
  return useMemo(() => {
    if (!assembly) return NOTHING;
    if (last?.assembly !== assembly || last.geometry !== geometry) {
      last = { assembly, geometry, analysis: analyseAssembly(assembly, (id) => geometry[id]?.mesh) };
    }
    return last.analysis;
  }, [assembly, geometry]);
}
