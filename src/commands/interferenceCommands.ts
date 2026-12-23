import { placeParts } from "@/assembly/parts";
import { boundsOf, overlapOf } from "@/kernel/assemblyShape";
import { activeTabIdNow } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { useGeometryStore } from "@/state/geometryStore";
import { useInterferenceStore, type InterferenceCheck } from "@/state/interferenceStore";

import { activeMeshOf } from "./mateCommands";

/** Finds every pair of components that share volume. The kernel works on the main thread, so
 * the window gets a turn between pairs; starting again or closing the results stops it. */
export async function runInterferenceCheck(): Promise<void> {
  const { assembly } = useDocumentStore.getState().document;
  if (!assembly) return;
  const { parts, missing } = placeParts(assembly, activeMeshOf());
  if (parts.length < 2) {
    useGeometryStore
      .getState()
      .showToast(
        missing.length > 0 ? "The components' part files aren't loaded — relink them first" : "Insert at least two components first",
        5000,
      );
    return;
  }

  let check: InterferenceCheck = {
    tabId: activeTabIdNow(),
    running: true,
    clashes: [],
    parts,
    missing,
    failed: [],
    selected: null,
  };
  const publish = (patch: Partial<InterferenceCheck>) => {
    // Keeps what the user picked in the list meanwhile.
    check = { ...check, selected: useInterferenceStore.getState().check?.selected ?? null, ...patch };
    useInterferenceStore.setState({ check });
  };
  publish({ selected: null });
  const stopped = () => useInterferenceStore.getState().check?.parts !== parts;

  const boxes = parts.map(boundsOf);
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      if (!boxes[i]!.intersectsBox(boxes[j]!)) continue;
      await new Promise((resolve) => setTimeout(resolve));
      if (stopped()) return;
      const between: [string, string] = [parts[i]!.componentId, parts[j]!.componentId];
      try {
        const overlap = overlapOf(parts[i]!, parts[j]!);
        if (overlap) publish({ clashes: [...check.clashes, { ...overlap, between }] });
      } catch (error) {
        console.error("Interference check failed for a pair", error);
        publish({ failed: [...check.failed, between] });
      }
    }
  }
  publish({ running: false });
}

export function selectClash(index: number | null): void {
  const { check } = useInterferenceStore.getState();
  if (check) useInterferenceStore.setState({ check: { ...check, selected: index } });
}

export function closeInterferenceCheck(): void {
  useInterferenceStore.setState({ check: null });
}
