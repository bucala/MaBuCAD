import {
  initialMate,
  kindAccepts,
  mateGeometry,
  preferredMover,
  relativeTransform,
  solveAssembly,
  type MeshOf,
} from "@/assembly/mates";
import { activeTabIdNow, useAssemblyStore } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { useGeometryStore } from "@/state/geometryStore";
import { mateSessionNow, useMateStore } from "@/state/mateStore";
import type { AssemblyMate, ComponentTransform, MateEnd, MateKind } from "@/types/document";

/** Making and editing mates, and moving components that have them. */

const LABELS: Record<MateKind, string> = {
  coincident: "Coincident",
  concentric: "Concentric",
  parallel: "Parallel",
  distance: "Distance",
  angle: "Angle",
  lock: "Lock",
};

const toast = (message: string, duration?: number) => useGeometryStore.getState().showToast(message, duration);

/** Meshes of the active tab's components. */
export function activeMeshOf(): MeshOf {
  const geometry = useAssemblyStore.getState().tabs[activeTabIdNow()] ?? {};
  return (componentId) => geometry[componentId]?.mesh;
}

export function startMate(kind: MateKind): void {
  const { assembly } = useDocumentStore.getState().document;
  if (!assembly) return;
  if (assembly.components.filter((component) => !component.suppressed).length < 2) {
    toast("A mate joins two components — insert another one first", 5000);
    return;
  }
  useAssemblyStore.getState().selectComponent(activeTabIdNow(), null);
  useMateStore.getState().startPicking(kind);
}

/** A click on a component's face or edge while a mate is being made. */
export function pickMateEnd(end: MateEnd): void {
  const picking = mateSessionNow()?.picking;
  const assembly = useDocumentStore.getState().document.assembly;
  if (!picking || !assembly) return;
  const { kind, first } = picking;

  if (kind === "lock") {
    end = { componentId: end.componentId };
  } else {
    const mesh = activeMeshOf()(end.componentId);
    const geometry = mesh && end.ref ? mateGeometry(mesh, end.ref) : null;
    if (!geometry || !kindAccepts(kind, geometry)) {
      toast(
        kind === "concentric"
          ? "Pick a round face, or a circular or straight edge"
          : "Pick a flat or round face, or a straight or circular edge",
      );
      return;
    }
  }
  if (!first) {
    useMateStore.getState().pickFirst(end);
    return;
  }
  if (first.componentId === end.componentId) {
    // Changing one's mind about the first pick is likelier than wanting an impossible mate.
    useMateStore.getState().pickFirst(end);
    toast("Now pick a face or edge of another component");
    return;
  }
  addMate(kind, [first, end]);
}

function addMate(kind: MateKind, ends: [MateEnd, MateEnd]): void {
  const assembly = useDocumentStore.getState().document.assembly!;
  const mates = assembly.mates ?? [];
  const transforms = ends.map(
    (end) => assembly.components.find((component) => component.id === end.componentId)!.transform,
  ) as [ComponentTransform, ComponentTransform];

  let held: Pick<AssemblyMate, "aligned" | "value" | "offset">;
  if (kind === "lock") {
    held = { aligned: true, offset: relativeTransform(...transforms) };
  } else {
    const meshOf = activeMeshOf();
    const [a, b] = ends.map((end, i) => ({
      geometry: mateGeometry(meshOf(end.componentId)!, end.ref!)!,
      transform: transforms[i]!,
    }));
    held = initialMate(kind, a!, b!);
  }

  const numbers = mates
    .filter((mate) => mate.kind === kind)
    .map((mate) => Number(/(\d+)$/.exec(mate.name)?.[1] ?? 0));
  const mate: AssemblyMate = {
    id: crypto.randomUUID(),
    name: `${LABELS[kind]}${Math.max(0, ...numbers) + 1}`,
    kind,
    ends,
    ...held,
  };
  // A tidy number reads better, but a component that can't move at all needs the exact one.
  const tidy = mate.value === undefined ? mate : { ...mate, value: Math.round(mate.value * 1000) / 1000 || 0 };
  if (applyMates([...mates, tidy], tidy, false) || applyMates([...mates, mate], mate)) useMateStore.getState().selectMate(mate.id);
  else useMateStore.getState().startPicking(kind);
}

/** Stores a changed mate list with the components moved to suit it — or, when `changed`
 * can't be made to hold, says so and leaves the assembly as it was. */
function applyMates(mates: AssemblyMate[], changed: AssemblyMate, explain = true): boolean {
  const { document, setMates } = useDocumentStore.getState();
  const assembly = document.assembly!;
  const mover = preferredMover(assembly.components, mates, changed.ends, changed.id);
  const { transforms, unsolved } = solveAssembly({ ...assembly, mates }, activeMeshOf(), mover ? [mover] : []);
  if (!changed.suppressed && unsolved.includes(changed.id)) {
    if (explain) {
      toast(
        mover
          ? `${changed.name} can't hold together with the other mates`
          : `${changed.name} can't hold: both components are grounded`,
        6000,
      );
    }
    return false;
  }
  setMates(mates, transforms);
  return true;
}

/** Edits a mate; returns whether the assembly could follow. */
export function updateMate(id: string, patch: Partial<Pick<AssemblyMate, "value" | "aligned" | "suppressed">>): boolean {
  const mates = useDocumentStore.getState().document.assembly?.mates ?? [];
  const current = mates.find((mate) => mate.id === id);
  if (!current) return false;
  const changed = { ...current, ...patch };
  return applyMates(
    mates.map((mate) => (mate.id === id ? changed : mate)),
    changed,
  );
}

/** Deletes a mate. Its components stay where they are. */
export function removeMate(id: string): void {
  const { document, setMates } = useDocumentStore.getState();
  const mates = document.assembly?.mates;
  if (!mates?.some((mate) => mate.id === id)) return;
  setMates(
    mates.filter((mate) => mate.id !== id),
    new Map(),
  );
  if (mateSessionNow()?.selectedId === id) useMateStore.getState().selectMate(null);
}

/** Moves a component as far towards `target` as its mates allow, taking along whatever is
 * mated to it. Returns false when it could not move at all. */
export function moveComponent(id: string, target: ComponentTransform): boolean {
  const { document, setComponentTransforms } = useDocumentStore.getState();
  const assembly = document.assembly;
  const component = assembly?.components.find((candidate) => candidate.id === id);
  if (!assembly || !component || component.grounded) return false;

  const components = assembly.components.map((c) => (c.id === id ? { ...c, transform: target } : c));
  const { transforms, unsolved } = solveAssembly({ ...assembly, components }, activeMeshOf(), [id], "drag");
  if (assembly.mates?.some((mate) => unsolved.includes(mate.id) && mate.ends.some((end) => end.componentId === id))) {
    return false;
  }
  const next = new Map(transforms);
  if (!next.has(id)) next.set(id, target);
  setComponentTransforms(next);
  return !sameTransform(next.get(id)!, component.transform);
}

function sameTransform(a: ComponentTransform, b: ComponentTransform): boolean {
  const flip = a.quaternion.reduce((sum, value, i) => sum + value * b.quaternion[i]!, 0) < 0 ? -1 : 1;
  return (
    a.position.every((value, i) => Math.abs(value - b.position[i]!) < 1e-5) &&
    a.quaternion.every((value, i) => Math.abs(value - flip * b.quaternion[i]!) < 1e-7)
  );
}

/** Re-solves after a part file changed shape. Waits until every component is loaded, so the
 * result doesn't depend on which one arrived first. */
export function settleAssembly(): void {
  const { document, settleComponents } = useDocumentStore.getState();
  const assembly = document.assembly;
  if (!assembly?.mates?.length) return;
  const geometry = useAssemblyStore.getState().tabs[activeTabIdNow()] ?? {};
  const waiting = assembly.components.some(
    ({ id, suppressed }) => !suppressed && (!geometry[id] || geometry[id].status === "loading"),
  );
  if (!waiting) settleComponents(solveAssembly(assembly, activeMeshOf()).transforms);
}
