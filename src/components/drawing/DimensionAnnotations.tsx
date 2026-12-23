import { useRef, useState } from "react";

import { dimensionShape, dimensionText, movedTo } from "@/kernel/dimensionShape";
import { useDrawingToolStore } from "@/state/drawingToolStore";
import type { DrawingDimensionData, DrawingOrdinateChainData } from "@/types/document";

import styles from "./DrawingSheet.module.css";

/** Matches `DrawingSheet.tsx`'s own constant — see its doc comment for why every drag
 * handler on this sheet divides by it rather than sharing one export. */
const SHEET_SCALE = 2.5;

const ARROW_LENGTH = 2;
const ARROW_WIDTH = 0.7;

type ToleranceMode = NonNullable<DrawingDimensionData["toleranceMode"]>;

/** A small "V" arrowhead at `(tipX, tipY)`, pointing back along the unit vector
 * `(dirX, dirY)` — the same shape `SketchDimensions.tsx`'s own `arrowheadPoints` draws for
 * the 3D viewport's sketch dimensions, reimplemented here in plain SVG-point-string form
 * since this sheet renders with raw `<polygon>`s, not three.js `<Line>`s. */
function arrowheadPoints(tipX: number, tipY: number, dirX: number, dirY: number): string {
  const backX = tipX + dirX * ARROW_LENGTH;
  const backY = tipY + dirY * ARROW_LENGTH;
  const perpX = -dirY * ARROW_WIDTH;
  const perpY = dirX * ARROW_WIDTH;
  return `${tipX},${tipY} ${backX + perpX},${backY + perpY} ${backX - perpX},${backY - perpY}`;
}

/** The label background rect's own size per tolerance mode — deviation/limits both need a
 * taller box for their own stacked second line, and deviation needs the extra width its
 * nominal-plus-stacked-pair layout takes up. */
const LABEL_BOX: Record<ToleranceMode, { width: number; height: number }> = {
  none: { width: 18, height: 6.4 },
  basic: { width: 18, height: 6.4 },
  symmetric: { width: 24, height: 6.4 },
  fit: { width: 22, height: 6.4 },
  deviation: { width: 28, height: 9 },
  limits: { width: 18, height: 9 },
};

/** How much paper the value covers. */
function labelBox(dimension: DrawingDimensionData): { width: number; height: number } {
  const mode = dimension.toleranceMode ?? "none";
  const box = LABEL_BOX[mode];
  const text = dimensionText(dimension, dimension.value);
  // Beside a leader or an arc the value takes only the room it needs.
  if (dimension.kind === "angle" || dimension.kind === "radius" || dimension.kind === "diameter") {
    return { width: text.length * 2 + 2 + box.width - LABEL_BOX.none.width, height: mode === "none" ? 5 : box.height };
  }
  return dimension.diametral ? { ...box, width: box.width + 3 } : box;
}

function signed(value: number): string {
  return value >= 0 ? `+${value.toFixed(2)}` : value.toFixed(2);
}

/** The label's own content for every tolerance mode — a plain nominal for "none", a boxed
 * nominal for "basic" (ASME Y14.5's "theoretically exact" convention: the frame itself
 * carries no tolerance, so nothing else is drawn), a single ± value for "symmetric", a
 * stacked +upper/-lower pair to the right of the nominal for "deviation", the two absolute
 * limit values stacked in place of the nominal for "limits", and the nominal plus an ISO
 * 286 class designation for "fit". */
function DimensionLabelContent({ dimension }: { dimension: DrawingDimensionData }) {
  const mode: ToleranceMode = dimension.toleranceMode ?? "none";
  const nominal = dimensionText(dimension, dimension.value);
  const unit = dimension.kind === "angle" ? "°" : "";
  const upper = dimension.toleranceUpper ?? 0;
  const lower = dimension.toleranceLower ?? 0;

  if (dimension.lost) {
    return (
      <text textAnchor="middle" dominantBaseline="middle" className={styles.dimensionLabel}>
        {nominal} ?
      </text>
    );
  }

  if (mode === "limits") {
    return (
      <>
        <text y={-1.6} textAnchor="middle" className={styles.dimensionLabel}>
          {dimensionText(dimension, dimension.value + upper)}
        </text>
        <text y={2.4} textAnchor="middle" className={styles.dimensionLabel}>
          {dimensionText(dimension, dimension.value + lower)}
        </text>
      </>
    );
  }

  if (mode === "deviation") {
    return (
      <>
        <text x={-3} textAnchor="end" dominantBaseline="middle" className={styles.dimensionLabel}>
          {nominal}
        </text>
        <text x={-1} y={-1.4} textAnchor="start" className={styles.dimensionLabelSmall}>
          {signed(upper)}
          {unit}
        </text>
        <text x={-1} y={2.4} textAnchor="start" className={styles.dimensionLabelSmall}>
          {signed(lower)}
          {unit}
        </text>
      </>
    );
  }

  if (mode === "symmetric") {
    return (
      <text textAnchor="middle" dominantBaseline="middle" className={styles.dimensionLabel}>
        {nominal} ±{Math.abs(upper).toFixed(2)}
        {unit}
      </text>
    );
  }

  if (mode === "fit") {
    return (
      <text textAnchor="middle" dominantBaseline="middle" className={styles.dimensionLabel}>
        {nominal} {dimension.fitClass}
      </text>
    );
  }

  if (mode === "basic") {
    return (
      <>
        <rect
          x={-(nominal.length * 1.5 + 2)}
          y={-3}
          width={nominal.length * 3 + 4}
          height={6}
          className={styles.dimensionBasicBox}
        />
        <text textAnchor="middle" dominantBaseline="middle" className={styles.dimensionLabel}>
          {nominal}
        </text>
      </>
    );
  }

  return (
    <text textAnchor="middle" dominantBaseline="middle" className={styles.dimensionLabel}>
      {nominal}
    </text>
  );
}

/**
 * One drawing-level dimension (`annotation.smart-dimension`'s own data): a distance, an
 * angle, a radius or a diameter, drawn as `dimensionShape` lays it out, with a value that
 * can be dragged.
 *
 * Unlike a sketch dimension, this never drives geometry: it is read-only annotation over an
 * already-projected view (see `DrawingDimensionData`'s own doc comment). Double-click opens
 * a tolerance form (none/symmetric/deviation/limits/basic/fit, matching the tolerance-type
 * dropdown every mainstream CAD package's own dimension property panel offers).
 */
export function DimensionView({
  dimension,
  selected,
  onSelect,
  onEdit,
}: {
  dimension: DrawingDimensionData;
  selected: boolean;
  onSelect: () => void;
  onEdit: (patch: Partial<DrawingDimensionData>) => void;
}) {
  const zoom = useDrawingToolStore((state) => state.zoom);
  const dragOrigin = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const [editing, setEditing] = useState(false);

  const { extensions, lines, arc, arrows, label } = dimensionShape(dimension);
  const box = labelBox(dimension);

  return (
    <g
      data-drawing-dimension={dimension.id}
      data-kind={dimension.kind}
      className={selected ? styles.dimensionSelected : styles.dimension}
    >
      {extensions.map(([a, b], i) => (
        <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className={styles.extensionLine} />
      ))}
      {lines.map(([a, b], i) => (
        <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className={styles.dimensionLine} />
      ))}
      {arc && <path d={arc} fill="none" className={styles.dimensionLine} />}
      {arrows.map(({ tip, back }, i) => (
        <polygon key={i} points={arrowheadPoints(tip.x, tip.y, back.x, back.y)} className={styles.dimensionArrow} />
      ))}
      <g
        transform={`translate(${label.x} ${label.y})`}
        onClick={(event) => {
          event.stopPropagation();
          onSelect();
        }}
        onDoubleClick={(event) => {
          event.stopPropagation();
          setEditing(true);
        }}
        onPointerDown={(event) => {
          if (editing) return;
          event.stopPropagation();
          onSelect();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragOrigin.current = { x: event.clientX, y: event.clientY, ox: dimension.offsetX, oy: dimension.offsetY };
        }}
        onPointerMove={(event) => {
          if (!dragOrigin.current) return;
          const dx = (event.clientX - dragOrigin.current.x) / (SHEET_SCALE * zoom);
          const dy = (event.clientY - dragOrigin.current.y) / (SHEET_SCALE * zoom);
          onEdit(movedTo(dimension, dragOrigin.current.ox + dx, dragOrigin.current.oy + dy));
        }}
        onPointerUp={() => {
          dragOrigin.current = null;
        }}
      >
        {dimension.toleranceMode !== "basic" && (
          <rect x={-box.width / 2} y={-box.height / 2} width={box.width} height={box.height} className={styles.dimensionLabelBg} />
        )}
        <DimensionLabelContent dimension={dimension} />
        {editing && (
          <foreignObject x={-55} y={6} width={110} height={92}>
            <DimensionToleranceForm
              dimension={dimension}
              onDone={(patch) => {
                onEdit(patch);
                setEditing(false);
              }}
            />
          </foreignObject>
        )}
      </g>
    </g>
  );
}

const TOLERANCE_MODE_LABELS: Record<ToleranceMode, string> = {
  none: "none",
  symmetric: "symmetric (±)",
  deviation: "deviation (+/-)",
  limits: "limits (stacked)",
  basic: "basic (boxed)",
  fit: "fit (ISO 286)",
};

function DimensionToleranceForm({
  dimension,
  onDone,
}: {
  dimension: DrawingDimensionData;
  onDone: (patch: Partial<DrawingDimensionData>) => void;
}) {
  const [mode, setMode] = useState<ToleranceMode>(dimension.toleranceMode ?? "none");
  const [upper, setUpper] = useState(String(dimension.toleranceUpper ?? 0.1));
  const [lower, setLower] = useState(String(dimension.toleranceLower ?? -0.1));
  const [fitClass, setFitClass] = useState(dimension.fitClass ?? "H7");

  const round = dimension.kind === "radius" || dimension.kind === "diameter";
  const [size, setSize] = useState(dimension.kind);

  const commit = () =>
    onDone({
      ...(size !== dimension.kind && {
        kind: size,
        value: size === "diameter" ? dimension.value * 2 : dimension.value / 2,
      }),
      toleranceMode: mode,
      toleranceUpper: Number(upper) || 0,
      toleranceLower: Number(lower) || 0,
      fitClass,
    });

  return (
    <div className={styles.gdtForm} onClick={(event) => event.stopPropagation()}>
      {round && (
        <select
          aria-label="Shown as"
          value={size}
          onChange={(event) => setSize(event.target.value as typeof size)}
          className={styles.gdtFormInput}
        >
          <option value="diameter">diameter (⌀)</option>
          <option value="radius">radius (R)</option>
        </select>
      )}
      <select value={mode} onChange={(event) => setMode(event.target.value as ToleranceMode)} className={styles.gdtFormInput}>
        {(Object.keys(TOLERANCE_MODE_LABELS) as ToleranceMode[]).filter((key) => key !== "fit" || dimension.kind !== "angle").map((key) => (
          <option key={key} value={key}>
            {TOLERANCE_MODE_LABELS[key]}
          </option>
        ))}
      </select>
      {(mode === "symmetric" || mode === "deviation" || mode === "limits") && (
        <div className={styles.gdtFormRow}>
          <input
            value={upper}
            placeholder={mode === "symmetric" ? "±" : "+upper"}
            onChange={(event) => setUpper(event.target.value)}
            className={styles.gdtFormInput}
          />
          {mode !== "symmetric" && (
            <input
              value={lower}
              placeholder="-lower"
              onChange={(event) => setLower(event.target.value)}
              className={styles.gdtFormInput}
            />
          )}
        </div>
      )}
      {mode === "fit" && (
        <input
          value={fitClass}
          placeholder="H7"
          onChange={(event) => setFitClass(event.target.value)}
          className={styles.gdtFormInput}
        />
      )}
      <button type="button" className={styles.gdtFormDone} onClick={commit}>
        Done
      </button>
    </div>
  );
}

/**
 * One ordinate dimension chain (`annotation.ordinate`'s own data) — a single baseline from
 * the shared datum along the chain's own axis, with a tick + offset label per point, the
 * ISO 129-1 convention for "every value measured from the same zero" dimensioning.
 */
export function OrdinateChainView({
  chain,
  selected,
  onSelect,
}: {
  chain: DrawingOrdinateChainData;
  selected: boolean;
  onSelect: () => void;
}) {
  if (chain.points.length === 0) return null;

  // The baseline runs from the datum to the farthest point along the chain's own axis, in
  // whichever direction the points actually lie — an ordinate chain's baseline is only ever
  // extended as far as it needs to be, not drawn past the last real value.
  const farthest = chain.points.reduce((max, point) =>
    Math.abs((chain.axis === "x" ? point.x : point.y) - (chain.axis === "x" ? chain.datumX : chain.datumY)) >
    Math.abs((chain.axis === "x" ? max.x : max.y) - (chain.axis === "x" ? chain.datumX : chain.datumY))
      ? point
      : max,
  );
  const baselineEnd =
    chain.axis === "x" ? { x: farthest.x, y: chain.datumY } : { x: chain.datumX, y: farthest.y };

  return (
    <g
      className={selected ? styles.dimensionSelected : styles.dimension}
      onClick={(event) => {
        event.stopPropagation();
        onSelect();
      }}
    >
      <line
        x1={chain.datumX}
        y1={chain.datumY}
        x2={baselineEnd.x}
        y2={baselineEnd.y}
        className={styles.dimensionLine}
      />
      <circle cx={chain.datumX} cy={chain.datumY} r={1.2} className={styles.ordinateDatumDot} />
      {chain.points.map((point) => {
        const footX = chain.axis === "x" ? point.x : chain.datumX;
        const footY = chain.axis === "x" ? chain.datumY : point.y;
        const labelX = chain.axis === "x" ? point.x : chain.datumX - 10;
        const labelY = chain.axis === "x" ? chain.datumY - 10 : point.y;
        return (
          <g key={point.id} className={point.lost ? styles.annotationLost : undefined} data-lost={point.lost}>
            <line x1={point.x} y1={point.y} x2={footX} y2={footY} className={styles.extensionLine} />
            <text x={labelX} y={labelY} textAnchor="middle" className={styles.dimensionLabel}>
              {point.value.toFixed(2)}
              {point.lost && " ?"}
            </text>
          </g>
        );
      })}
    </g>
  );
}
