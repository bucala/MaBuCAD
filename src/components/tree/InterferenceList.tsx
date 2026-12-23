import { closeInterferenceCheck, runInterferenceCheck, selectClash } from "@/commands/interferenceCommands";
import { fillTemplate, useTranslation } from "@/i18n/useTranslation";
import { useActiveComponentGeometry } from "@/state/assemblyStore";
import { useDocumentStore } from "@/state/documentStore";
import { checkIsCurrent, useInterferenceCheck } from "@/state/interferenceStore";

import styles from "./AssemblyTree.module.css";

const formatVolume = (volume: number) => volume.toLocaleString(undefined, { maximumSignificantDigits: 4 });

/** Results of Interference: which components run into each other, and by how much. */
export function InterferenceList() {
  const { t } = useTranslation();
  const check = useInterferenceCheck();
  const components = useDocumentStore((state) => state.document.assembly?.components);
  const geometry = useActiveComponentGeometry();
  if (!check || !components) return null;

  const current = checkIsCurrent(check, components, geometry);
  const nameOf = (id: string) => components.find((component) => component.id === id)?.name ?? "?";
  const pair = (ids: readonly string[]) => ids.map(nameOf).join(" – ");
  const complete = check.failed.length === 0 && check.missing.length === 0;

  return (
    <div className={styles.check} data-testid="interference">
      <div className={styles.heading}>{t("assembly.interference", "Interference")}</div>
      <div role="status">
        {!current ? (
          <div className={`${styles.empty} ${styles.badgeWarning}`}>
            {t("assembly.clash.stale", "The assembly has changed since this check.")}
          </div>
        ) : check.running ? (
          <div className={styles.empty}>{t("assembly.clash.running", "Checking…")}</div>
        ) : (
          <div className={styles.empty}>
            {check.clashes.length > 0
              ? fillTemplate(t("assembly.clash.found", "Overlapping pairs: {{count}}"), { count: check.clashes.length })
              : complete
                ? t("assembly.clash.none", "No components overlap.")
                : t("assembly.clash.noneChecked", "No overlap among the components that could be checked.")}
          </div>
        )}
      </div>
      {current && check.clashes.length > 0 && (
        <div role="listbox" aria-label={t("assembly.interference", "Interference")}>
          {check.clashes.map((clash, index) => (
            <button
              key={clash.between.join()}
              type="button"
              role="option"
              aria-selected={index === check.selected}
              className={styles.row}
              title={pair(clash.between)}
              onClick={() => selectClash(index === check.selected ? null : index)}
            >
              <span className={styles.name}>{pair(clash.between)}</span>
              <span className={styles.badge}>{formatVolume(clash.volume)} mm³</span>
            </button>
          ))}
        </div>
      )}
      {check.missing.length > 0 && (
        <div className={`${styles.empty} ${styles.badgeWarning}`}>
          {t("assembly.clash.missing", "Not checked, part file missing")}: {check.missing.join(", ")}
        </div>
      )}
      {check.failed.map((ids) => (
        <div key={ids.join()} className={`${styles.empty} ${styles.badgeWarning}`}>
          {t("assembly.clash.failed", "Could not be checked")}: {pair(ids)}
        </div>
      ))}
      <div className={styles.actions}>
        <button type="button" className={styles.action} onClick={() => void runInterferenceCheck()}>
          {t("assembly.clash.again", "Check Again")}
        </button>
        <button type="button" className={styles.action} onClick={closeInterferenceCheck}>
          {t("assembly.clash.close", "Close Check")}
        </button>
      </div>
    </div>
  );
}
