import { useEffect, useRef, useState } from "react";

import { sheetPointFromClientRect } from "@/kernel/drawingGeometry";
import { pickPlace, type PickedPlace } from "@/kernel/placePicking";
import type { DrawingViewData } from "@/types/document";

import styles from "./DrawingSheet.module.css";

/** Shows what a click would pick: a corner or centre as a square, an edge or a circle by
 * drawing over it. Keeps its own state, so that moving the mouse doesn't redraw the sheet. */
export function PickPreview({
  views,
  tolerance,
  onlyViewId,
  sheet,
}: {
  views: DrawingViewData[];
  tolerance: number;
  onlyViewId?: string;
  sheet: { width: number; height: number };
}) {
  const group = useRef<SVGGElement>(null);
  const [place, setPlace] = useState<PickedPlace | null>(null);
  const { width, height } = sheet;

  useEffect(() => {
    const svg = group.current?.ownerSVGElement;
    if (!svg) return;
    let frame = 0;
    const move = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = svg.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const point = sheetPointFromClientRect(event.clientX, event.clientY, rect, width, height);
        setPlace(pickPlace(views, point, tolerance, onlyViewId));
      });
    };
    const leave = () => {
      cancelAnimationFrame(frame);
      setPlace(null);
    };
    svg.addEventListener("pointermove", move);
    svg.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      svg.removeEventListener("pointermove", move);
      svg.removeEventListener("pointerleave", leave);
    };
  }, [views, tolerance, onlyViewId, width, height]);

  return (
    <g ref={group} data-testid="pick-preview" className={styles.pickPreview}>
      {place?.line && <line x1={place.line[0].x} y1={place.line[0].y} x2={place.line[1].x} y2={place.line[1].y} />}
      {place?.circle && <circle cx={place.circle.x} cy={place.circle.y} r={place.circle.r} />}
      {place && !place.line && <rect x={place.x - 1} y={place.y - 1} width={2} height={2} />}
    </g>
  );
}
