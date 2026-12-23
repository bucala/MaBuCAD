import { MousePointerClick } from "lucide-react";

import { fillTemplate, useTranslation } from "@/i18n/useTranslation";
import { useDocumentStore } from "@/state/documentStore";
import { useViewportStore } from "@/state/viewportStore";
import { clearSlot, slotRefs, type PickSlot } from "@/topology/meshRefs";
import type { Feature } from "@/types/document";

import styles from "./PropertyManager.module.css";

interface PickFieldProps {
  feature: Feature;
  slot: PickSlot;
  /** What the button starts picking, e.g. "Select Faces". */
  action: string;
  /** Shown while nothing is picked: what the feature does without a selection. */
  empty: string;
}

/** One viewport selection of a feature: starts and stops picking, says what is held, and
 * clears it. The clicks themselves are handled by `SolidModel.tsx`. */
export function PickField({ feature, slot, action, empty }: PickFieldProps) {
  const { t } = useTranslation();
  const active = useViewportStore((state) => state.pickingFeatureId === feature.id && state.pickSlot === slot);
  const setPicking = useViewportStore((state) => state.setPicking);
  const beginFeatureEdit = useDocumentStore((state) => state.beginFeatureEdit);
  const updateParameters = useDocumentStore((state) => state.updateParameters);

  const refs = slotRefs(feature.parameters, slot);
  const edges = refs.filter((ref) => ref.kind === "edge").length;
  // 0.36.0 stored an end face without names; it still counts as chosen.
  const count = refs.length || (slot === "upToFace" && feature.parameters.upToFace ? 1 : 0);

  return (
    <>
      <button
        type="button"
        className={styles.actionButton}
        aria-pressed={active}
        onClick={() => setPicking(active ? null : feature.id, slot)}
      >
        <MousePointerClick size={14} strokeWidth={1.75} />
        {active ? t("propertyManager.doneSelecting", "Done Selecting") : action}
      </button>
      <p className={styles.sectionHint}>
        {count === 0
          ? empty
          : edges > 0
            ? fillTemplate(t("propertyManager.edgeCount", "{{count}} edge(s) selected."), { count })
            : fillTemplate(t("propertyManager.faceCount", "{{count}} face(s) selected."), { count })}
        {active &&
          ` ${t("propertyManager.pickingHint", "Click on the model; click a selected item again to remove it.")}`}
      </p>
      {count > 0 && (
        <button
          type="button"
          className={styles.actionButton}
          onClick={() => {
            beginFeatureEdit(feature.id);
            updateParameters(feature.id, clearSlot(slot));
          }}
        >
          {t("propertyManager.clearSelection", "Clear Selection")}
        </button>
      )}
    </>
  );
}
