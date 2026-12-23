import type { AssembledModel } from "@/kernel/assemblyShape";
import {
  rebuildAndProjectAlong,
  rebuildAndProjectAuxiliary,
  rebuildAndProjectPart,
  rebuildAndProjectSection,
  type ProjectedGeometry,
} from "@/kernel/drawingProjection";
import { hasOldViewDirections, lineOfCut, viewAxes, type ViewAxes } from "@/kernel/viewAxes";
import type { Sketch } from "@/sketch/types";
import type { CadDocument, DrawingSheetData, DrawingViewData, StandardProjectionKind } from "@/types/document";

import {
  clampBrokenBand,
  alignmentTargetFor,
  clampCropRegion,
  DEFAULT_PROJECTION_METHOD,
  positionDerivedView,
  repositionStandardViews,
} from "./drawingViewLayout";

/** What the views are drawn from. */
export interface ViewSource {
  document: CadDocument;
  sketches: Record<string, Sketch>;
  assembled?: AssembledModel;
}

/** How views were drawn before v0.41.0. */
const OLD_AXES: Record<StandardProjectionKind, Pick<ViewAxes, "xAxis" | "direction">> = {
  front: { xAxis: [1, 0, 0], direction: [0, 0, 1] },
  top: { xAxis: [1, 0, 0], direction: [0, -1, 0] },
  bottom: { xAxis: [-1, 0, 0], direction: [0, 1, 0] },
  right: { xAxis: [0, 1, 0], direction: [1, 0, 0] },
  left: { xAxis: [0, -1, 0], direction: [-1, 0, 0] },
  back: { xAxis: [1, 0, 0], direction: [0, 0, -1] },
  iso: { xAxis: [1, 1, 0], direction: [1, -1, 1] },
};

/** An old sheet calls its main view Front whichever side it shows. The lines tell, as long as
 * the model hasn't changed since; otherwise it is taken for the front, as it always was. */
async function mainDirectionOf(sheet: DrawingSheetData, source: ViewSource): Promise<StandardProjectionKind> {
  if (sheet.mainDirection) return sheet.mainDirection;
  const main = sheet.views.find((view) => isStandard(view) && view.projection === "front");
  if (!main) return "front";
  const names = Object.keys(OLD_AXES) as StandardProjectionKind[];
  const lines = ({ visiblePaths, hiddenPaths }: Pick<ProjectedGeometry, "visiblePaths" | "hiddenPaths">) =>
    JSON.stringify([visiblePaths, hiddenPaths]);
  const drawn = await rebuildAndProjectAlong(
    source.document,
    source.sketches,
    names.map((name) => OLD_AXES[name]),
    source.assembled,
  );
  return names.find((_, index) => drawn?.[index] && lines(drawn[index]) === lines(main)) ?? "front";
}

const isStandard = (view: DrawingViewData) => !view.kind || view.kind === "standard";

/** Only what a projection produces: a view keeps its place, scale and links. */
const cacheOf = (from: ProjectedGeometry | DrawingViewData) => ({
  visiblePaths: from.visiblePaths,
  hiddenPaths: from.hiddenPaths,
  width: from.width,
  height: from.height,
  originX: from.originX,
  originY: from.originY,
  threadPaths: from.threadPaths,
  holeTargets: from.holeTargets,
  itemMap: from.itemMap,
  places: from.places,
});

/**
 * Draws every view of a sheet again from its source: sections are cut and auxiliary views
 * tilted anew, and detail, crop and broken views follow the view they were taken from.
 * `null` when the source has no geometry.
 */
export async function refreshViews(
  sheet: DrawingSheetData,
  source: ViewSource,
): Promise<Required<Pick<DrawingSheetData, "views" | "mainDirection">> | null> {
  const old = hasOldViewDirections(sheet);
  const mainDirection = await mainDirectionOf(sheet, source);
  const projected = await rebuildAndProjectPart(source.document, source.sketches, source.assembled, mainDirection);
  if (!projected) return null;

  let views = sheet.views.map((view) =>
    isStandard(view) ? { ...view, ...cacheOf(projected.views[view.projection]) } : view,
  );
  // Side views that used to lie down now stand up, and need other gaps between them.
  if (old) views = repositionStandardViews(views, sheet.projectionMethod ?? DEFAULT_PROJECTION_METHOD);

  // A view always comes after the one it was made from.
  for (const view of [...views]) {
    if (isStandard(view)) continue;
    const next = await refreshDerived(view, views, sheet, source, mainDirection, old);
    views = views.map((candidate) => (candidate.id === view.id ? next : candidate));
  }
  return { views, mainDirection };
}

async function refreshDerived(
  view: DrawingViewData,
  views: DrawingViewData[],
  sheet: DrawingSheetData,
  { document, sketches, assembled }: ViewSource,
  main: StandardProjectionKind,
  old: boolean,
): Promise<DrawingViewData> {
  const find = (id: string) => views.find((candidate) => candidate.id === id);

  if (view.section) {
    const { section } = view;
    const parent = find(section.sourceViewId);
    const slot = parent?.projection ?? section.baseProjection ?? (section.axis === "z" ? "top" : "front");
    const axes = viewAxes(slot, main);
    const line = lineOfCut(axes, section);
    if (!line) return view;
    const geometry = await rebuildAndProjectSection(document, sketches, axes, section, assembled);
    if (!geometry) return view;
    const next = { ...view, ...cacheOf(geometry), hatchPaths: geometry.hatchPaths };
    if (!parent) return next;
    const across = line.orientation !== section.orientation;
    const refreshed: DrawingViewData = {
      ...next,
      ...(across && positionDerivedView(parent, next, line.orientation === "vertical" ? "horizontal" : "vertical")),
      section: {
        ...section,
        baseProjection: slot as Exclude<StandardProjectionKind, "iso">,
        orientation: line.orientation,
        localScreenPosition: positionOfLine(parent, line),
      },
    };
    const link = alignmentTargetFor(refreshed, views);
    return link ? { ...refreshed, [link.axis]: link.coordinate } : refreshed;
  }

  if (view.auxiliaryOf) {
    const { baseProjection, tiltAxis, angle } = view.auxiliaryOf;
    const axes = viewAxes(baseProjection, main);
    const geometry = await rebuildAndProjectAuxiliary(document, sketches, axes, tiltAxis, angle, assembled);
    return geometry ? { ...view, ...cacheOf(geometry) } : view;
  }

  const sourceViewId = (view.detailOf ?? view.cropOf ?? view.brokenOf)?.sourceViewId;
  const parent = sourceViewId === undefined ? undefined : find(sourceViewId);
  const before = sheet.views.find(({ id }) => id === sourceViewId);
  if (!parent || !before) return view;
  // The same place on the model, if the model has grown past the view's old corner. An old
  // sheet's views have turned, so there it stays at the same place in the view.
  const corner = (of: DrawingViewData) => ({ x: of.originX ?? 0, y: (of.originY ?? 0) + of.height });
  const known = !old && [before, parent].every(({ originX, originY }) => originX !== undefined && originY !== undefined);
  const dx = known ? corner(before).x - corner(parent).x : 0;
  const dy = known ? corner(parent).y - corner(before).y : 0;
  const { width, height, ...lines } = cacheOf(parent);

  if (view.detailOf) {
    const { visiblePaths, hiddenPaths, itemMap, places } = lines;
    const { cx, cy } = view.detailOf;
    return {
      ...view,
      visiblePaths,
      hiddenPaths,
      itemMap,
      places,
      detailOf: { ...view.detailOf, cx: cx + dx, cy: cy + dy, sourceHeight: height },
    };
  }
  if (view.cropOf) {
    const { x, y } = view.cropOf;
    const crop = clampCropRegion(width, height, { ...view.cropOf, x: x + dx, y: y + dy });
    return {
      ...view,
      ...lines,
      width: crop.width,
      height: crop.height,
      cropOf: { ...view.cropOf, ...crop, sourceHeight: height },
    };
  }
  if (view.brokenOf) {
    const { orientation, start, end } = view.brokenOf;
    const [extent, shift] = orientation === "vertical" ? [width, dx] : [height, dy];
    return {
      ...view,
      ...lines,
      width,
      height,
      brokenOf: { ...view.brokenOf, ...clampBrokenBand(extent, start + shift, end + shift) },
    };
  }
  return view;
}

/** Where a line along the view's axes lies in the view as drawn, from its left or its top. */
const positionOfLine = (
  view: DrawingViewData,
  { orientation, at }: { orientation: "horizontal" | "vertical"; at: number },
): number => (orientation === "vertical" ? at - (view.originX ?? 0) : (view.originY ?? 0) + view.height - at);
