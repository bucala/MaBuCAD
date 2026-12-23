import { useEffect } from "react";

import { settleAssembly } from "@/commands/mateCommands";
import { useActiveComponentGeometry, useAssemblyStore } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { useWorkspaceStore } from "@/state/workspaceStore";

/** Keeps the active Assembly tab's loaded component geometry in step with its component
 * list: inserting, relinking or un-suppressing a component loads it; deleting one drops it. */
export function useAssemblySync(): void {
  const tabId = useWorkspaceStore((state) => state.activeId);
  const components = useDocumentStore((state) => state.document.assembly?.components);

  useEffect(() => {
    if (components) useAssemblyStore.getState().sync(tabId, components);
  }, [tabId, components]);

  // A part saved with new dimensions moves whatever is mated to it. Nothing happens when the
  // mates already hold, so this also settles down after its own change.
  const mates = useDocumentStore((state) => state.document.assembly?.mates);
  const geometry = useActiveComponentGeometry();
  useEffect(() => {
    if (mates?.length) settleAssembly();
  }, [components, mates, geometry]);
}
