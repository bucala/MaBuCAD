import { BALLOON_RADIUS } from "@/commands/balloons";
import type { DrawingBalloonData } from "@/types/document";

import styles from "./DrawingSheet.module.css";
import { AnchorHandle, useDrag } from "./SymbolAnnotations";

/** An item number in a circle, with a leader ending in a dot on the part it stands for. */
export function BalloonView({
  balloon,
  number,
  selected,
  onSelect,
  onMove,
  onMoveAnchor,
}: {
  balloon: DrawingBalloonData;
  /** `null` when the part is gone from the assembly. */
  number: number | null;
  selected: boolean;
  onSelect: () => void;
  onMove: (labelX: number, labelY: number) => void;
  onMoveAnchor: (anchorX: number, anchorY: number) => void;
}) {
  const { anchorX, anchorY, labelX, labelY } = balloon;
  const drag = useDrag(onMove, labelX, labelY);
  const length = Math.hypot(anchorX - labelX, anchorY - labelY);
  const toEdge = length > BALLOON_RADIUS ? BALLOON_RADIUS / length : 1;

  return (
    <g className={selected ? styles.dimensionSelected : styles.dimension} data-testid="balloon">
      <line
        x1={anchorX}
        y1={anchorY}
        x2={labelX + (anchorX - labelX) * toEdge}
        y2={labelY + (anchorY - labelY) * toEdge}
        className={styles.leaderLine}
      />
      <circle cx={anchorX} cy={anchorY} r={0.7} className={styles.balloonDot} />
      <AnchorHandle x={anchorX} y={anchorY} selected={selected} onSelect={onSelect} onMove={onMoveAnchor} />
      <g
        transform={`translate(${labelX} ${labelY})`}
        onClick={(event) => {
          event.stopPropagation();
          onSelect();
        }}
        {...drag}
      >
        <circle r={BALLOON_RADIUS} className={number === null ? styles.balloonLost : styles.balloonCircle} />
        <text textAnchor="middle" dominantBaseline="central" className={styles.balloonNumber}>
          {number ?? "?"}
        </text>
      </g>
    </g>
  );
}
