import { create } from "zustand";

import type { PlacedPart } from "@/assembly/parts";
import type { Overlap } from "@/kernel/assemblyShape";
import type { AssemblyComponent } from "@/types/document";

import type { TabGeometry } from "./assemblyStore";
import { useWorkspaceStore } from "./workspaceStore";

export interface Clash extends Overlap {
  /** The two components, by id. */
  between: [string, string];
}

/** One interference check of one Assembly tab. Not part of the document. */
export interface InterferenceCheck {
  tabId: string;
  running: boolean;
  clashes: Clash[];
  /** What was checked, to tell when the assembly has changed since. */
  parts: readonly PlacedPart[];
  /** Names of components left out because their part isn't loaded. */
  missing: string[];
  /** Pairs the kernel couldn't work out. */
  failed: [string, string][];
  /** Index into `clashes`; the only one shown in the viewport while set. */
  selected: number | null;
}

export const useInterferenceStore = create<{ check: InterferenceCheck | null }>(() => ({ check: null }));

/** The active tab's check, or null. */
export function useInterferenceCheck(): InterferenceCheck | null {
  const tabId = useWorkspaceStore((state) => state.activeId);
  return useInterferenceStore((state) => (state.check?.tabId === tabId ? state.check : null));
}

/** Whether every checked component is still the same part in the same place. */
export function checkIsCurrent(
  { parts }: InterferenceCheck,
  components: readonly AssemblyComponent[],
  geometry: TabGeometry,
): boolean {
  const now = components.filter((component) => !component.suppressed && geometry[component.id]?.mesh);
  return (
    now.length === parts.length &&
    now.every(
      ({ id, transform }, i) =>
        parts[i]!.componentId === id && parts[i]!.transform === transform && parts[i]!.mesh === geometry[id]!.mesh,
    )
  );
}
