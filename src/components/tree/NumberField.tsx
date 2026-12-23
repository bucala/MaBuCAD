import { useEffect, useState } from "react";

import styles from "./AssemblyTree.module.css";

function format(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/** A number that applies on Enter or when the field loses focus, and Escape restores. */
export function NumberField({
  label,
  value,
  disabled,
  onCommit,
}: {
  label: string;
  value: number;
  disabled: boolean;
  /** Returning false means the value was refused, and the field shows the old one again. */
  onCommit: (value: number) => boolean | void;
}) {
  const [text, setText] = useState(format(value));
  useEffect(() => setText(format(value)), [value]);

  const commit = () => {
    const parsed = Number(text.replace(",", "."));
    if (Number.isFinite(parsed) && format(parsed) !== format(value) && onCommit(parsed) !== false) return;
    setText(format(value));
  };

  return (
    <input
      className={styles.panelInput}
      aria-label={label}
      inputMode="decimal"
      value={text}
      disabled={disabled}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        if (event.key === "Escape") {
          setText(format(value));
          (event.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}
