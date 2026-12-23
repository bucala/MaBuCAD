import { Euler, MathUtils, Quaternion } from "three";

import { runRelinkComponent } from "@/commands/assemblyCommands";
import { moveComponent } from "@/commands/mateCommands";
import { useAssemblyAnalysis } from "@/hooks/useAssemblyAnalysis";
import { fillTemplate, useTranslation } from "@/i18n/useTranslation";
import {
  selectComponentNow,
  useActiveComponentGeometry,
  useSelectedComponentId,
  type ComponentGeometry,
} from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { useGeometryStore } from "@/state/geometryStore";
import type { AssemblyComponent, ComponentTransform } from "@/types/document";

import { FeatureTree } from "./FeatureTree";
import { InterferenceList } from "./InterferenceList";
import { MateList } from "./MateList";
import { NumberField } from "./NumberField";
import styles from "./AssemblyTree.module.css";

/** An Assembly's Feature Manager: its own origin planes (the usual feature tree) above the
 * component list, with actions and a numeric placement panel for the selected component. */
export function AssemblyManager() {
  return (
    <div className={styles.manager}>
      <div className={styles.origin}>
        <FeatureTree />
      </div>
      <AssemblyTree />
    </div>
  );
}

function AssemblyTree() {
  const { t } = useTranslation();
  const components = useDocumentStore((state) => state.document.assembly?.components ?? []);
  const geometry = useActiveComponentGeometry();
  const selectedId = useSelectedComponentId();
  const selected = components.find((component) => component.id === selectedId) ?? null;
  const { freedom } = useAssemblyAnalysis();

  return (
    <div className={styles.components} data-testid="assembly-tree">
      <InterferenceList />
      <div className={styles.heading}>{t("assembly.tree.title", "Components")}</div>
      {components.length === 0 && (
        <div className={styles.empty}>
          {t("assembly.tree.empty", "No components yet. Insert a saved part with Insert Component.")}
        </div>
      )}
      <div role="tree" aria-label={t("assembly.tree.title", "Components")}>
        {components.map((component) => (
          <ComponentRow
            key={component.id}
            component={component}
            geometry={geometry[component.id]}
            freedom={freedom.get(component.id)}
            selected={component.id === selectedId}
          />
        ))}
      </div>
      {selected && <ComponentActions component={selected} status={geometry[selected.id]?.status} />}
      {selected && <PlacementPanel component={selected} held={freedom.get(selected.id) === 0} />}
      <MateList />
    </div>
  );
}

function ComponentRow({
  component,
  geometry,
  freedom,
  selected,
}: {
  component: AssemblyComponent;
  geometry: ComponentGeometry | undefined;
  freedom: number | undefined;
  selected: boolean;
}) {
  const { t } = useTranslation();
  const status = component.suppressed ? null : geometry?.status;

  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={selected}
      className={`${styles.row} ${component.suppressed ? styles.rowSuppressed : ""}`}
      title={geometry?.message ?? component.source.fileName}
      onClick={() => selectComponentNow(selected ? null : component.id)}
    >
      <span className={styles.name}>{component.name}</span>
      {component.grounded && <span className={styles.badge}>{t("assembly.tree.grounded", "Grounded")}</span>}
      {!component.grounded && !component.suppressed && freedom !== undefined && (
        <span
          className={styles.badge}
          title={t("assembly.tree.freedomHint", "How many ways the component can still move (6 = completely free)")}
        >
          {freedom === 0
            ? t("assembly.tree.held", "Fully placed")
            : fillTemplate(t("assembly.tree.freedom", "{{count}} DOF"), { count: freedom })}
        </span>
      )}
      {status === "loading" && <span className={styles.badge}>{t("assembly.tree.loading", "Loading…")}</span>}
      {status === "missing" && (
        <span className={`${styles.badge} ${styles.badgeWarning}`}>{t("assembly.tree.missing", "File missing")}</span>
      )}
      {status === "error" && (
        <span className={`${styles.badge} ${styles.badgeWarning}`}>{t("assembly.tree.error", "Error")}</span>
      )}
    </button>
  );
}

function ComponentActions({ component, status }: { component: AssemblyComponent; status?: ComponentGeometry["status"] }) {
  const { t } = useTranslation();
  const update = useDocumentStore((state) => state.updateComponent);

  return (
    <div className={styles.actions}>
      <button type="button" className={styles.action} onClick={() => void runRelinkComponent(component.id)}>
        {t("assembly.tree.relink", "Relink…")}
        {status === "missing" || status === "error" ? " ⚠" : ""}
      </button>
      <button
        type="button"
        className={styles.action}
        onClick={() => update(component.id, { grounded: !component.grounded })}
      >
        {component.grounded ? t("assembly.tree.float", "Float") : t("assembly.tree.ground", "Ground")}
      </button>
      <button
        type="button"
        className={styles.action}
        onClick={() => update(component.id, { suppressed: !component.suppressed })}
      >
        {component.suppressed ? t("assembly.tree.unsuppress", "Unsuppress") : t("assembly.tree.suppress", "Suppress")}
      </button>
      <button
        type="button"
        className={styles.action}
        onClick={() => {
          useDocumentStore.getState().removeComponent(component.id);
          selectComponentNow(null);
        }}
      >
        {t("assembly.tree.delete", "Delete")}
      </button>
    </div>
  );
}

const AXES = ["X", "Y", "Z"] as const;

function rotationDegrees(transform: ComponentTransform): [number, number, number] {
  const euler = new Euler().setFromQuaternion(new Quaternion(...transform.quaternion), "XYZ");
  return [euler.x, euler.y, euler.z].map((radians) => MathUtils.radToDeg(radians)) as [number, number, number];
}

/** Numeric placement: position in mm and rotation as XYZ Euler angles in degrees. A value
 * applies on Enter or when the field loses focus — one undo step per edited field, not per
 * keystroke. */
function PlacementPanel({ component, held }: { component: AssemblyComponent; held: boolean }) {
  const { t } = useTranslation();
  const { transform, grounded } = component;
  const rotation = rotationDegrees(transform);

  /** Moves within what the mates allow; says so when that is nothing at all. */
  const move = (next: ComponentTransform): boolean => {
    const moved = moveComponent(component.id, next);
    if (!moved) useGeometryStore.getState().showToast("The component's mates don't let it move that way");
    return moved;
  };

  const setPosition = (axis: number, value: number) => {
    const position = [...transform.position] as ComponentTransform["position"];
    position[axis] = value;
    return move({ ...transform, position });
  };

  const setRotation = (axis: number, value: number) => {
    const degrees = [...rotation];
    degrees[axis] = value;
    const [x, y, z] = degrees.map((d) => MathUtils.degToRad(d));
    const q = new Quaternion().setFromEuler(new Euler(x, y, z, "XYZ"));
    return move({ ...transform, quaternion: [q.x, q.y, q.z, q.w] });
  };

  return (
    <div className={styles.panel} data-testid="component-placement">
      <span className={styles.panelLabel}>{t("assembly.panel.position", "Position (mm)")}</span>
      {AXES.map((axis, index) => (
        <NumberField
          key={`p${axis}`}
          label={`${axis} position`}
          value={transform.position[index]!}
          disabled={grounded || held}
          onCommit={(value) => setPosition(index, value)}
        />
      ))}
      <span className={styles.panelLabel}>{t("assembly.panel.rotation", "Rotation (°)")}</span>
      {AXES.map((axis, index) => (
        <NumberField
          key={`r${axis}`}
          label={`${axis} rotation`}
          value={rotation[index]!}
          disabled={grounded || held}
          onCommit={(value) => setRotation(index, value)}
        />
      ))}
      {grounded && (
        <span className={styles.hint}>
          {t("assembly.panel.groundedHint", "A grounded component can't be moved. Float it to reposition it.")}
        </span>
      )}
      {held && !grounded && (
        <span className={styles.hint}>
          {t("assembly.panel.heldHint", "Its mates hold this component in place. Suppress or delete one to move it.")}
        </span>
      )}
      <span className={styles.hint}>
        {t("assembly.panel.source", "Source file")}: {component.source.path ?? component.source.fileName}
      </span>
    </div>
  );
}
