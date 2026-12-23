import type { MateStatus } from "@/assembly/mates";
import { removeMate, updateMate } from "@/commands/mateCommands";
import { useAssemblyAnalysis } from "@/hooks/useAssemblyAnalysis";
import { fillTemplate, useTranslation } from "@/i18n/useTranslation";
import { selectComponentNow } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { useMateSession, useMateStore } from "@/state/mateStore";
import type { AssemblyMate } from "@/types/document";

import { NumberField } from "./NumberField";
import styles from "./AssemblyTree.module.css";

/** The assembly's mates: what is being picked, the list, and the selected one's settings. */
export function MateList() {
  const { t } = useTranslation();
  const assembly = useDocumentStore((state) => state.document.assembly);
  const session = useMateSession();
  const { status } = useAssemblyAnalysis();
  if (!assembly || assembly.components.length === 0) return null;

  const mates = assembly.mates ?? [];
  const nameOf = (id: string) => assembly.components.find((component) => component.id === id)?.name ?? "?";
  const selected = mates.find((mate) => mate.id === session?.selectedId);
  const picking = session?.picking;

  return (
    <div className={styles.mates} data-testid="mate-list">
      <div className={styles.heading}>{t("assembly.mates.title", "Mates")}</div>
      {picking && (
        <div className={styles.picking} role="status">
          <strong>{t(`mate.${picking.kind}`, picking.kind[0]!.toUpperCase() + picking.kind.slice(1))}</strong>
          <span>
            {picking.first
              ? fillTemplate(
                  picking.kind === "lock"
                    ? t("assembly.mates.lockSecond", "{{name}} picked. Click the other component.")
                    : t("assembly.mates.pickSecond", "{{name}} picked. Click a face or edge of another component."),
                  { name: nameOf(picking.first.componentId) },
                )
              : picking.kind === "lock"
                ? t("assembly.mates.lockFirst", "Click the first component.")
                : t("assembly.mates.pickFirst", "Click a face or edge of the component to move.")}
          </span>
          <button type="button" className={styles.action} onClick={() => useMateStore.getState().stopPicking()}>
            {t("assembly.mates.cancel", "Cancel")}
          </button>
        </div>
      )}
      {mates.length === 0 && !picking && (
        <div className={styles.empty}>
          {t("assembly.mates.empty", "No mates yet. Pick one on the Assembly tab to join two components.")}
        </div>
      )}
      <div role="listbox" aria-label={t("assembly.mates.title", "Mates")}>
        {mates.map((mate) => (
          <button
            key={mate.id}
            type="button"
            role="option"
            aria-selected={mate.id === selected?.id}
            className={`${styles.row} ${mate.suppressed ? styles.rowSuppressed : ""}`}
            title={mate.ends.map((end) => nameOf(end.componentId)).join(" – ")}
            onClick={() => {
              selectComponentNow(null);
              useMateStore.getState().selectMate(mate.id === selected?.id ? null : mate.id);
            }}
          >
            <span className={styles.name}>{mate.name}</span>
            <MateBadge status={status.get(mate.id)} />
          </button>
        ))}
      </div>
      {selected && (
        <MateSettings
          key={selected.id}
          mate={selected}
          status={status.get(selected.id)}
          between={selected.ends.map((end) => nameOf(end.componentId)).join(" – ")}
        />
      )}
    </div>
  );
}

function MateBadge({ status }: { status: MateStatus | undefined }) {
  const { t } = useTranslation();
  if (status !== "lost" && status !== "broken") return null;
  return (
    <span className={`${styles.badge} ${styles.badgeWarning}`}>
      {status === "lost" ? t("assembly.mates.lost", "Face or edge missing") : t("assembly.mates.broken", "Doesn't hold")}
    </span>
  );
}

function MateSettings({
  mate,
  status,
  between,
}: {
  mate: AssemblyMate;
  status: MateStatus | undefined;
  between: string;
}) {
  const { t } = useTranslation();
  const hasValue = mate.kind === "distance" || mate.kind === "angle";

  return (
    <div data-testid="mate-settings">
      <div className={styles.panel}>
        <span className={styles.hint}>{between}</span>
        {hasValue && (
          <>
            <span className={styles.panelLabel}>
              {mate.kind === "distance"
                ? t("assembly.mates.distance", "Distance (mm)")
                : t("assembly.mates.angle", "Angle (°)")}
            </span>
            <NumberField
              label={mate.kind === "distance" ? "Mate distance" : "Mate angle"}
              value={mate.value ?? 0}
              disabled={false}
              onCommit={(value) => updateMate(mate.id, { value })}
            />
          </>
        )}
        {status === "lost" && (
          <span className={styles.hint}>
            {t(
              "assembly.mates.lostHint",
              "The part no longer has a face or edge this mate was made on. Delete the mate and make it again.",
            )}
          </span>
        )}
        {status === "broken" && (
          <span className={styles.hint}>
            {t("assembly.mates.brokenHint", "This mate and the others can't all hold. Suppress or change one of them.")}
          </span>
        )}
      </div>
      <div className={styles.actions}>
        {mate.kind !== "lock" && (
          <button
            type="button"
            className={styles.action}
            onClick={() => updateMate(mate.id, { aligned: !mate.aligned })}
          >
            {t("assembly.mates.flip", "Flip")}
          </button>
        )}
        <button
          type="button"
          className={styles.action}
          onClick={() => updateMate(mate.id, { suppressed: !mate.suppressed })}
        >
          {mate.suppressed ? t("assembly.tree.unsuppress", "Unsuppress") : t("assembly.tree.suppress", "Suppress")}
        </button>
        <button type="button" className={styles.action} onClick={() => removeMate(mate.id)}>
          {t("assembly.mates.delete", "Delete Mate")}
        </button>
      </div>
    </div>
  );
}
