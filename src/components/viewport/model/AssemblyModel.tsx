import { useEffect, useMemo } from "react";
import { PivotControls } from "@react-three/drei";
import { useThree, type ThreeEvent } from "@react-three/fiber";
import { BufferAttribute, BufferGeometry, LineSegments } from "three";

import { matrixToTransform, transformToMatrix } from "@/assembly/transforms";
import { moveComponent, pickMateEnd } from "@/commands/mateCommands";
import { useAssemblyAnalysis } from "@/hooks/useAssemblyAnalysis";
import { useIsDarkTheme } from "@/hooks/useIsDarkTheme";
import { useSceneAccentColor } from "@/hooks/useSceneAccentColor";
import type { MeshData } from "@/kernel/rebuild";
import { selectComponentNow, useActiveComponentGeometry, useSelectedComponentId } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { useSettingsStore } from "@/state/settingsStore";
import { checkIsCurrent, useInterferenceCheck, type Clash } from "@/state/interferenceStore";
import { useMateSession } from "@/state/mateStore";
import { edgeRefFromMesh, faceRefFromMesh, groupForRef } from "@/topology/meshRefs";
import type { TopoRef } from "@/topology/topoRef";
import type { AssemblyComponent, MateKind } from "@/types/document";

import { useClickGuard } from "../controls/useClickGuard";
import { nearestEdgeGroupId, snapToNearestEdge } from "./edgePicking";

/** Same red as an unbuildable feature: this needs fixing, it isn't a selection. */
const CLASH_COLOR = "#e5342b";

/** Same colour as a feature's picked faces and edges in `SolidModel.tsx`. */
const PICKED_COLOR = "#ff2f92";

/**
 * Renders the active Assembly: one mesh per loaded, unsuppressed component, placed by its
 * own transform. A left click selects a component; the selected one, unless grounded, gets
 * a move/rotate gizmo whose whole drag is a single undo step (`beginDragEdit`). Mates limit
 * where the gizmo can take it. While a mate is being made, clicks pick faces and edges
 * instead, and what is picked — or what the selected mate joins — is highlighted.
 */
export function AssemblyModel() {
  const components = useDocumentStore((state) => state.document.assembly?.components);
  const geometry = useActiveComponentGeometry();
  const selectedId = useSelectedComponentId();
  const mates = useDocumentStore((state) => state.document.assembly?.mates);
  const session = useMateSession();
  const { freedom } = useAssemblyAnalysis();
  if (!components) return null;

  const first = session?.picking?.first;
  const ends = first ? [first] : (mates?.find((mate) => mate.id === session?.selectedId)?.ends ?? []);

  return (
    <>
      {components.map((component) => {
        const mesh = geometry[component.id]?.mesh;
        if (component.suppressed || !mesh) return null;
        return (
          <PlacedComponent
            key={component.id}
            component={component}
            mesh={mesh}
            selected={component.id === selectedId}
            movable={!component.grounded && freedom.get(component.id) !== 0}
            picking={session?.picking?.kind ?? null}
            highlighted={ends.find((end) => end.componentId === component.id)?.ref}
          />
        );
      })}
      <Clashes components={components} />
    </>
  );
}

/** The shared volumes an interference check found, drawn through the parts around them. */
function Clashes({ components }: { components: AssemblyComponent[] }) {
  const check = useInterferenceCheck();
  const geometry = useActiveComponentGeometry();
  if (!check || !checkIsCurrent(check, components, geometry)) return null;
  const shown = check.selected === null ? check.clashes : check.clashes.slice(check.selected, check.selected + 1);
  return shown.map((clash) => <ClashVolume key={clash.between.join()} clash={clash} />);
}

function ClashVolume({ clash }: { clash: Clash }) {
  const geometry = useMemo(() => {
    const buffer = new BufferGeometry();
    buffer.setAttribute("position", new BufferAttribute(clash.positions, 3));
    buffer.setIndex(new BufferAttribute(clash.indices, 1));
    return buffer;
  }, [clash.positions, clash.indices]);
  useEffect(() => () => geometry.dispose(), [geometry]);

  return (
    <mesh geometry={geometry} raycast={() => null} renderOrder={1}>
      <meshBasicMaterial color={CLASH_COLOR} transparent opacity={0.75} depthTest={false} />
    </mesh>
  );
}

function PlacedComponent({
  component,
  mesh,
  selected,
  movable,
  picking,
  highlighted,
}: {
  component: AssemblyComponent;
  mesh: MeshData;
  selected: boolean;
  movable: boolean;
  picking: MateKind | null;
  highlighted: TopoRef | undefined;
}) {
  const matrix = useMemo(() => transformToMatrix(component.transform), [component.transform]);
  const body = (
    <>
      <ComponentMesh componentId={component.id} mesh={mesh} selected={selected} picking={picking} />
      {highlighted && <PickedHighlight mesh={mesh} picked={highlighted} />}
    </>
  );

  if (!selected || !movable || picking) {
    return (
      <group position={component.transform.position} quaternion={component.transform.quaternion}>
        {body}
      </group>
    );
  }

  return (
    <PivotControls
      matrix={matrix}
      autoTransform={false}
      fixed
      scale={90}
      depthTest={false}
      disableScaling
      annotations={false}
      onDragStart={() => useDocumentStore.getState().beginDragEdit()}
      onDrag={(local) => moveComponent(component.id, matrixToTransform(local))}
      onDragEnd={() => useDocumentStore.getState().endDragEdit()}
    >
      {body}
    </PivotControls>
  );
}

/** Where a click landed, in the component's own coordinates. */
function localPoint(event: ThreeEvent<MouseEvent>): [number, number, number] {
  return event.object.worldToLocal(event.point.clone()).toArray();
}

/** The picked face or edge, drawn over the component. */
function PickedHighlight({ mesh, picked }: { mesh: MeshData; picked: TopoRef }) {
  const geometry = useMemo(() => {
    const id = groupForRef(mesh, picked, (point) => nearestEdgeGroupId(mesh, point));
    const buffer = new BufferGeometry();
    if (picked.kind === "face") {
      const group = mesh.faceGroups.find((candidate) => candidate.id === id);
      buffer.setAttribute("position", new BufferAttribute(mesh.positions, 3));
      buffer.setIndex(
        new BufferAttribute(group ? mesh.indices.slice(group.start, group.start + group.count) : new Uint32Array(), 1),
      );
    } else {
      const group = mesh.edgeGroups.find((candidate) => candidate.id === id);
      const vertices = group ? mesh.edges.slice(group.start * 3, (group.start + group.count) * 3) : new Float32Array();
      buffer.setAttribute("position", new BufferAttribute(vertices, 3));
    }
    return buffer;
  }, [mesh, picked]);
  useEffect(() => () => geometry.dispose(), [geometry]);

  return picked.kind === "face" ? (
    <mesh geometry={geometry} raycast={() => null}>
      <meshBasicMaterial color={PICKED_COLOR} transparent opacity={0.6} polygonOffset polygonOffsetFactor={-1} />
    </mesh>
  ) : (
    <lineSegments geometry={geometry} raycast={() => null}>
      <lineBasicMaterial color={PICKED_COLOR} depthTest={false} />
    </lineSegments>
  );
}

function ComponentMesh({
  componentId,
  mesh,
  selected,
  picking,
}: {
  componentId: string;
  mesh: MeshData;
  selected: boolean;
  picking: MateKind | null;
}) {
  const isDark = useIsDarkTheme();
  const accent = useSceneAccentColor();
  const modelColor = useSettingsStore((state) => state.modelColor);
  const edgeColor = useSettingsStore((state) => state.modelEdgeColor);
  const isPick = useClickGuard();
  const raycaster = useThree((state) => state.raycaster);
  const picksEdges = picking !== null && picking !== "lock";

  const { body, edges } = useMemo(() => {
    const bodyGeometry = new BufferGeometry();
    bodyGeometry.setAttribute("position", new BufferAttribute(mesh.positions, 3));
    bodyGeometry.setAttribute("normal", new BufferAttribute(mesh.normals, 3));
    bodyGeometry.setIndex(new BufferAttribute(mesh.indices, 1));
    bodyGeometry.computeBoundingSphere();
    const edgeGeometry = new BufferGeometry();
    edgeGeometry.setAttribute("position", new BufferAttribute(mesh.edges, 3));
    edgeGeometry.computeBoundingSphere();
    return { body: bodyGeometry, edges: edgeGeometry };
  }, [mesh]);

  useEffect(
    () => () => {
      body.dispose();
      edges.dispose();
    },
    [body, edges],
  );

  const handleClick = (event: ThreeEvent<MouseEvent>) => {
    if (!isPick(event)) return;
    if (!picking) {
      event.stopPropagation();
      selectComponentNow(componentId);
      return;
    }
    // As in `SolidModel.tsx`: an edge on or in front of this face wins over the face.
    const edgeHit = picksEdges && event.intersections.find((hit) => hit.object.userData.isModelEdges === true);
    if (edgeHit && edgeHit.distance <= event.distance + raycaster.params.Line.threshold) return;
    event.stopPropagation();

    const at = (event.faceIndex ?? -1) * 3;
    const group = mesh.faceGroups.find((face) => at >= face.start && at < face.start + face.count);
    const ref = group && faceRefFromMesh(mesh, group.id, localPoint(event));
    if (ref) pickMateEnd({ componentId, ref });
  };

  const handleEdgeClick = (event: ThreeEvent<MouseEvent>) => {
    if (!isPick(event)) return;
    event.stopPropagation();
    const point = snapToNearestEdge(mesh, localPoint(event));
    const id = nearestEdgeGroupId(mesh, point);
    const ref = id === null ? null : edgeRefFromMesh(mesh, id, point);
    if (ref) pickMateEnd({ componentId, ref });
  };

  return (
    <>
      <mesh geometry={body} onClick={handleClick} userData={{ componentId }}>
        <meshStandardMaterial
          color={selected ? accent : (modelColor ?? (isDark ? "#b8c4d0" : "#c9d4e0"))}
          metalness={0.12}
          roughness={0.55}
        />
      </mesh>
      <lineSegments
        geometry={edges}
        userData={{ isModelEdges: true }}
        // Never `undefined`: r3f would assign that over the prototype's own method.
        raycast={picksEdges ? LineSegments.prototype.raycast : () => null}
        onClick={picksEdges ? handleEdgeClick : undefined}
      >
        <lineBasicMaterial color={edgeColor ?? (isDark ? "#1b1f24" : "#2b3138")} />
      </lineSegments>
    </>
  );
}
