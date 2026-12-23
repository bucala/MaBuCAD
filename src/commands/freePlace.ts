import type { DrawingDimensionData, DrawingSheetData, DrawingViewData } from "@/types/document";

import {
  alignmentLinkFor,
  alignmentTargetFor,
  DEFAULT_PROJECTION_METHOD,
  moveAlignedViews,
  repositionStandardViews,
  VIEW_GAP,
} from "./drawingViewLayout";

/** Finding room on a sheet for a view, so that none lands on top of another. */

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** What of the paper views may use: inside the border, clear of the title block. */
export interface SheetFrame {
  inside: Box;
  titleBlock: Box | null;
}

/** Something on the sheet, and how much empty paper a view keeps from it. */
interface Obstacle extends Box {
  gap: number;
}

/** The cutting line's arrows and letters around a view a section was taken from. */
const MARK_ROOM = 6;
/** Closest two views may come when there is no room for the usual gap. */
const MIN_GAP = 8;
/** The label under a view (`View` in `DrawingSheet.tsx`): its capitals are wide, and may
 * stand close to the next one. */
const LABEL = { top: 9, bottom: 18, character: 5.4, gap: 3 };

const boxAt = (x: number, y: number, width: number, height: number): Box => ({
  left: x - width / 2,
  right: x + width / 2,
  top: y - height / 2,
  bottom: y + height / 2,
});

const sizeOf = ({ width, height, scale }: Pick<DrawingViewData, "width" | "height" | "scale">) => ({
  width: width * scale,
  height: height * scale,
});

const overlaps = (a: Box, b: Box, gap = 0) =>
  a.left < b.right + gap - 1e-6 && b.left < a.right + gap - 1e-6 && a.top < b.bottom + gap - 1e-6 && b.top < a.bottom + gap - 1e-6;

const labelWidth = ({ label }: DrawingViewData) => label.length * LABEL.character;

/** A view's outline and, apart from it because it is often wider, its label. */
function boxesOf(view: DrawingViewData): [outline: Obstacle, label: Obstacle] {
  const { width, height } = sizeOf(view);
  const outline = boxAt(view.x, view.y, width, height);
  const half = labelWidth(view) / 2;
  return [
    { ...outline, gap: Infinity },
    { left: view.x - half, right: view.x + half, top: outline.bottom + LABEL.top, bottom: outline.bottom + LABEL.bottom, gap: LABEL.gap },
  ];
}

/** How much lower than usual, in mm, a view's label stands to keep clear of the horizontal
 * dimensions under the view. One dragged well below leaves it where it is. */
export function labelDrop(view: DrawingViewData, dimensions: readonly DrawingDimensionData[]): number {
  const [outline, label] = boxesOf(view);
  const lines = dimensions
    .filter(({ kind, parentViewId }) => kind === "horizontal" && parentViewId === view.id)
    .filter(({ x1, x2, offsetX }) => Math.min(x1, x2) + offsetX < label.right && Math.max(x1, x2) + offsetX > label.left)
    .map(({ y1, offsetY }) => y1 + offsetY - outline.bottom)
    .sort((a, b) => a - b);
  let drop = 0;
  for (const line of lines) {
    if (line > LABEL.top + drop - 2.5 && line < LABEL.bottom + drop + 2.5) drop = line + 2.5 - LABEL.top;
  }
  return drop;
}

/** Whether two views, labels included, are drawn over each other. */
export const viewsMeet = (a: DrawingViewData, b: DrawingViewData): boolean =>
  boxesOf(a).some((p) => boxesOf(b).some((q) => overlaps(p, q)));

/** As `boxesOf`, with the dimensions and notes that reach out of the view. */
function occupiedBy(view: DrawingViewData, sheet: DrawingSheetData): Obstacle[] {
  const [outline, label] = boxesOf(view);
  const box = { ...outline };
  const reach = (x: number, y: number, room: number) => {
    box.left = Math.min(box.left, x - room);
    box.right = Math.max(box.right, x + room);
    box.top = Math.min(box.top, y - room);
    box.bottom = Math.max(box.bottom, y + room);
  };
  const own = <T extends { parentViewId?: string }>(items: T[] | undefined) =>
    items?.filter(({ parentViewId }) => parentViewId === view.id) ?? [];
  for (const { kind, x1, y1, x2, y2, offsetX, offsetY } of own(sheet.dimensions)) {
    if (kind === "angle" || kind === "radius" || kind === "diameter") {
      reach(x1 + offsetX, y1 + offsetY, 5);
      continue;
    }
    reach(x1 + offsetX, y1 + offsetY, 3);
    reach(x2 + offsetX, y2 + offsetY, 3);
  }
  for (const { labelX, labelY } of [
    ...own(sheet.datums),
    ...own(sheet.gdtFrames),
    ...own(sheet.surfaceFinishes),
    ...own(sheet.welds),
    ...own(sheet.holeCallouts),
    ...own(sheet.balloons),
  ]) {
    reach(labelX, labelY, 5);
  }
  if (sheet.views.some(({ section }) => section?.sourceViewId === view.id)) {
    reach(outline.left, outline.top, MARK_ROOM);
    reach(outline.right, outline.bottom, MARK_ROOM);
  }
  const drop = labelDrop(view, sheet.dimensions ?? []);
  return [box, { ...label, top: label.top + drop, bottom: label.bottom + drop }];
}

/** Rows and columns as `TableView` draws them. */
function tableBox({ x, y, rows }: NonNullable<DrawingSheetData["tables"]>[number]): Box {
  const widths = (rows[0] ?? []).map((_, column) => Math.max(...rows.map((row) => (row[column]?.length ?? 0) * 1.8 + 6), 16));
  return { left: x, top: y, right: x + widths.reduce((sum, width) => sum + width, 0), bottom: y + 6 * (rows.length + 1) };
}

const obstaclesOn = (sheet: DrawingSheetData, frame: SheetFrame, except: string): Obstacle[] => [
  ...sheet.views.filter(({ id }) => id !== except).flatMap((view) => occupiedBy(view, sheet)),
  ...[
    ...(sheet.tables ?? []).map(tableBox),
    ...(sheet.notes ?? []).map(({ x, y, text, fontSize }) => ({
      left: x,
      top: y - fontSize,
      right: x + Math.max(...text.split("\n").map((line) => line.length)) * fontSize * 0.6,
      bottom: y + text.split("\n").length * fontSize * 1.3,
    })),
    ...(frame.titleBlock ? [frame.titleBlock] : []),
  ].map((box) => ({ ...box, gap: MIN_GAP })),
];

export interface Placement {
  view: DrawingViewData;
  /** `aside`: no room in line with its source, so it stands elsewhere on the sheet and no
   * longer moves with it. `outside`: the sheet has no room left at all. */
  room: "ok" | "aside" | "outside";
}

/**
 * Where a new view goes: the place it asks for if that is free, otherwise the free one
 * nearest to it. A view aligned with its source is first moved along the line they share.
 */
export function placeView(view: DrawingViewData, sheet: DrawingSheetData, frame: SheetFrame): Placement {
  const obstacles = obstaclesOn(sheet, frame, view.id);
  const { width, height } = sizeOf(view);
  const { inside } = frame;
  const free = (x: number, y: number, gap: number) =>
    boxesOf({ ...view, x, y }).every((own) =>
      obstacles.every((obstacle) => !overlaps(own, obstacle, Math.min(gap, own.gap, obstacle.gap))),
    );
  const onSheet = (x: number, y: number) =>
    boxesOf({ ...view, x, y }).every(
      (box) => box.left >= inside.left && box.right <= inside.right && box.top >= inside.top && box.bottom <= inside.bottom,
    );

  const link = alignmentTargetFor(view, sheet.views);
  const wanted = { x: view.x, y: view.y, ...(link ? { [link.axis]: link.coordinate } : {}) };
  const source = sheet.views.find(({ id }) => id === (link?.sourceId ?? sourceOf(view)));
  const from = source ?? wanted;
  const at = ({ x, y }: { x: number; y: number }, extra?: Partial<DrawingViewData>) => ({ ...view, ...extra, x, y });
  // Beside each thing in the way, and against the edges of the usable paper.
  const halfLabel = Math.max(labelWidth(view), width) / 2;
  const columns = (gap: number) => [
    wanted.x,
    ...obstacles.flatMap(({ left, right }) => [
      left - gap - width / 2,
      right + gap + width / 2,
      left - MIN_GAP - halfLabel,
      right + MIN_GAP + halfLabel,
    ]),
    inside.left + halfLabel,
    inside.right - halfLabel,
  ];
  const rows = (gap: number) => [
    wanted.y,
    ...obstacles.flatMap(({ top, bottom }) => [
      top - gap - height / 2,
      top - MIN_GAP - LABEL.bottom - height / 2,
      bottom + gap + height / 2,
    ]),
    inside.top + height / 2,
    inside.bottom - LABEL.bottom - height / 2,
  ];
  const nearest = (spots: { x: number; y: number }[], ok: (x: number, y: number) => boolean) =>
    spots
      .filter(({ x, y }) => ok(x, y))
      .reduce<{ x: number; y: number } | null>((best, spot) => {
        const away = ({ x, y }: { x: number; y: number }) =>
          Math.hypot(x - wanted.x, y - wanted.y) + Math.hypot(x - from.x, y - from.y) / 4;
        return !best || away(spot) < away(best) - 1e-6 ? spot : best;
      }, null);
  const inLine = (gap: number) =>
    link?.axis === "x"
      ? rows(gap).map((y) => ({ x: wanted.x, y }))
      : columns(gap).map((x) => ({ x, y: wanted.y }));

  if (free(wanted.x, wanted.y, MIN_GAP) && onSheet(wanted.x, wanted.y)) return { view: at(wanted), room: "ok" };
  for (const gap of [VIEW_GAP, MIN_GAP]) {
    const spot = nearest(inLine(gap), (x, y) => free(x, y, gap) && onSheet(x, y));
    if (spot) return { view: at(spot), room: "ok" };
  }
  for (const gap of [VIEW_GAP, MIN_GAP]) {
    const ys = rows(gap);
    const spot = nearest(
      columns(gap).flatMap((x) => ys.map((y) => ({ x, y }))),
      (x, y) => free(x, y, gap) && onSheet(x, y),
    );
    if (spot) return { view: at(spot, link ? { alignmentUnlocked: true } : {}), room: link ? "aside" : "ok" };
  }
  const beyond = nearest(inLine(VIEW_GAP), (x, y) => free(x, y, MIN_GAP));
  return { view: at(beyond ?? wanted), room: "outside" };
}

const sourceOf = (view: DrawingViewData) => (view.detailOf ?? view.cropOf ?? view.brokenOf)?.sourceViewId;

const isStandard = ({ kind }: DrawingViewData) => !kind || kind === "standard";

/**
 * Makes room after views have grown or one was added: standard views get their usual gaps
 * back, and sections, details and the like move out of the way. What already overlapped before was put there by hand and stays.
 */
export function settleViews(before: DrawingSheetData, sheet: DrawingSheetData, frame: SheetFrame): DrawingViewData[] {
  let views = sheet.views;
  const old = new Map(before.views.map((view) => [view.id, view]));
  const newlyMeet = (a: DrawingViewData, b: DrawingViewData) => {
    if (!viewsMeet(a, b)) return false;
    const [oldA, oldB] = [old.get(a.id), old.get(b.id)];
    return !oldA || !oldB || !viewsMeet(oldA, oldB);
  };
  const standard = views.filter(isStandard);
  if (standard.some((a, i) => standard.slice(i + 1).some((b) => newlyMeet(a, b)))) {
    views = repositionStandardViews(views, sheet.projectionMethod ?? DEFAULT_PROJECTION_METHOD);
  }
  for (const { id } of sheet.views) {
    const view = views.find((candidate) => candidate.id === id)!;
    if (isStandard(view)) continue;
    if (!views.some((other) => other.id !== id && newlyMeet(view, other))) continue;
    const { view: placed } = placeView(view, { ...sheet, views }, frame);
    if (placed.alignmentUnlocked !== view.alignmentUnlocked && alignmentLinkFor(view, views)) {
      views = views.map((candidate) => (candidate.id === id ? placed : candidate));
    } else {
      views = moveAlignedViews(views, id, placed.x, placed.y);
    }
  }
  return views;
}
