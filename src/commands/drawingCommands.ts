import type { MeshOf } from "@/assembly/mates";
import { billOfMaterials, placeParts, type BomLine } from "@/assembly/parts";
import { assembleModel, loadAssemblyParts } from "@/commands/assemblySource";
import { reattachBalloons } from "@/commands/balloons";
import {
  alignmentLinkFor,
  DEFAULT_PROJECTION_METHOD,
  clampBrokenBand,
  clampCropRegion,
  layoutInitialViews,
  positionDerivedView,
  VIEW_GAP,
  SHEET_MARGIN,
} from "@/commands/drawingViewLayout";
import { openFile, readFileAtPath, statAtPath } from "@/io/files";
import { materialOf, PART_FILE_EXTENSION, parseSavedModel } from "@/io/partFiles";
import { partOf } from "@/kernel/componentLoader";
import {
  rebuildAndProjectAuxiliary,
  rebuildAndProjectPart,
  rebuildAndProjectSection,
  type AuxiliaryTiltAxis,
} from "@/kernel/drawingProjection";
import { viewsMatchSource } from "@/kernel/drawingStaleness";
import { contentHash } from "@/kernel/rebuildCache";
import {
  cutThroughLine,
  directionName,
  hasOldViewDirections,
  sectionAxes,
  viewAxes,
} from "@/kernel/viewAxes";
import type { PointEntity, Sketch } from "@/sketch/types";
import { useDocumentStore } from "@/state/documentStore";
import { useDrawingToolStore } from "@/state/drawingToolStore";
import { useGeometryStore } from "@/state/geometryStore";
import { sheetFrame } from "@/state/sheetFrame";
import { withDrawingViewPositions } from "@/state/drawingViewMovement";
import { useWorkspaceStore } from "@/state/workspaceStore";
import type {
  CadDocument,
  DrawingItem,
  DrawingSheetData,
  DrawingViewData,
  ScreenAxis,
  StandardProjectionKind,
} from "@/types/document";

import { placeView, settleViews } from "./freePlace";
import { reattachAnnotations } from "./reattachAnnotations";
import { refreshViews } from "./refreshDrawingViews";

/**
 * Drawing-only commands: Insert Model View and Update Views.
 *
 * Both read a saved `.mabucad` Part or Assembly file independently of whatever tabs happen to be open
 * (see `workspaceStore.ts`'s own doc comment on why a Drawing references a file rather
 * than another open document directly) and project it into the active Drawing's sheet.
 */

const EXTENSION = PART_FILE_EXTENSION;

/** A dialog or kernel job can finish after the user switches tabs or edits the sheet. */
function captureDrawingCommand(): () => boolean {
  const { activeId } = useWorkspaceStore.getState();
  const { drawing } = useDocumentStore.getState().document;
  return () => {
    if (useWorkspaceStore.getState().activeId === activeId &&
        useDocumentStore.getState().document.drawing === drawing) return true;
    useGeometryStore.getState().showToast("Drawing command cancelled because the drawing changed");
    return false;
  };
}

/** Adds a view where there is room for it and tells how that went. */
function addWhereFree(
  sheet: DrawingSheetData,
  view: DrawingViewData,
  created: string,
  refreshed?: Pick<DrawingSheetData, "items" | "tables">,
): void {
  const { showToast } = useGeometryStore.getState();
  const placed = placeView(view, sheet, sheetFrame(sheet));
  useDocumentStore.getState().addDrawingView(placed.view, refreshed);
  useDrawingToolStore.getState().resetPicking();
  if (placed.room === "ok") showToast(created);
  else if (placed.room === "aside") showToast(`${created}. No room in line with its source, so it stands on its own`, 6000);
  else showToast(`${created}, but the sheet has no room for it. Choose a larger sheet`, 7000);
}

/** Views made now would not fit the ones an old drawing still has. */
function needsUpdateFirst(sheet: DrawingSheetData): boolean {
  if (!hasOldViewDirections(sheet)) return false;
  useGeometryStore.getState().showToast("This drawing is from an older version — run Update Views first", 6000);
  return true;
}

/** Picks a saved Part or Assembly file, projects every direction (cheap — `rebuildAndProjectPart`
 * always computes all seven regardless of how many get placed), and opens the orientation
 * picker rather than placing any view itself — the user's chosen direction becomes the
 * drawing's own "front" and is the only view `runPlaceModelView` places. */
export async function runInsertModelView(): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();

  try {
    const picked = await openFile([EXTENSION, "json"]);
    if (!picked) return;

    const text = new TextDecoder().decode(picked.data);
    showToast("Generating views…", 15000);
    const source = await sourceFromText(text, picked.name, picked.path);
    if (!isCurrent()) return;

    const projected = await rebuildAndProjectPart(source.document, source.sketches, modelOf(source));
    if (!projected) {
      showToast(`${picked.name} has no geometry to project`, 5000);
      return;
    }

    const sourceStamp = picked.path ? (await statAtPath(picked.path)) ?? undefined : undefined;
    if (!isCurrent()) return;
    useDrawingToolStore.getState().openModelViewPicker({
      fileName: picked.name,
      path: picked.path,
      // Stamped/hashed here, while the picked file is still in hand, and carried through to
      // `runPlaceModelView` unchanged — same provenance `DrawingSheetData.sourceStamp` and
      // `sourceContentHash` always needed, just computed before the user's orientation pick
      // instead of after.
      sourceStamp,
      sourceContentHash: source.contentHash,
      views: projected.views,
      items: partsListOf(source).items,
    });
    showToast("Choose the model's main view orientation", 3000);
  } catch (error) {
    showToast(`Insert Model View failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}

/** `ModelViewOrientationDialog.tsx`'s own confirm action: places the picked direction as the
 * drawing's sole initial view, tagged `projection: "front"` — `layoutInitialViews` and every
 * later Projected View/alignment computation already anchor the whole standard-view set on
 * whichever view *is* front, so the chosen direction becoming "front" is what makes the rest
 * of the layout machinery treat it as the main view without any further change. */
export function runPlaceModelView(direction: StandardProjectionKind): void {
  const picker = useDrawingToolStore.getState().modelViewPicker;
  if (!picker || useDocumentStore.getState().document.kind !== "drawing") return;

  const existingMethod = useDocumentStore.getState().document.drawing?.projectionMethod;
  const method = existingMethod ?? DEFAULT_PROJECTION_METHOD;
  const geometry = { front: { ...picker.views[direction], scale: 1 } };
  // Every direction's real projected size, for `layoutInitialViews`'s room reservation —
  // whichever ones the user adds later via Projected View unfold from the chosen direction
  // and have these sizes, so reserving space
  // for them now means the group never has to shift once they actually appear.
  const { front, right, iso } = picker.views;
  const model = [front.width, front.height, right.width];
  const extent = (axis: readonly number[]) => axis.reduce((sum, part, i) => sum + Math.abs(part) * model[i]!, 0);
  const roomSizes = Object.fromEntries(
    (Object.keys(picker.views) as StandardProjectionKind[]).map((key) => {
      const { xAxis, yAxis } = viewAxes(key, direction);
      const size = key === "iso" ? iso : { width: extent(xAxis), height: extent(yAxis) };
      return [key, { width: size.width, height: size.height, scale: 1 }];
    }),
  );

  useDocumentStore.getState().setDrawingSheet({
    sourcePart: { fileName: picker.fileName, path: picker.path },
    sourceStamp: picker.sourceStamp,
    sourceContentHash: picker.sourceContentHash,
    views: layoutInitialViews(geometry, method, roomSizes),
    mainDirection: direction,
    projectionMethod: method,
    items: picker.items,
  });
  useDrawingToolStore.getState().closeModelViewPicker();
  useGeometryStore.getState().showToast(`Inserted view of ${picker.fileName}`);
}

/** Toggles the sheet's `projectionMethod` (ISO-E ↔ ISO-A) and re-lays out every placed
 * standard view to match — the title block's own projection-method symbol cell calls this
 * on click. */
export function runToggleProjectionMethod(): void {
  const sheet = useDocumentStore.getState().document.drawing;
  if (!sheet) return;
  const next = (sheet.projectionMethod ?? DEFAULT_PROJECTION_METHOD) === "ISO-E" ? "ISO-A" : "ISO-E";
  useDocumentStore.getState().layoutDrawingViews(next);
}

interface DrawingSource {
  document: CadDocument;
  sketches: Record<string, Sketch>;
  label: string;
  path: string | null;
  /** Covers everything the views are drawn from, an assembly's parts included. */
  contentHash: string;
  /** An assembly's loaded parts, by component. */
  meshOf?: MeshOf;
}

async function sourceFromText(text: string, label: string, path: string | null): Promise<DrawingSource> {
  const { document, sketches } = parseSavedModel(text, label);
  const hash = contentHash(text);
  if (!document.assembly) return { document, sketches, label, path, contentHash: hash };

  const meshOf = await loadAssemblyParts(document);
  const parts = placeParts(document.assembly, meshOf).parts.map(({ mesh }) => partOf(mesh)?.contentHash);
  return { document, sketches, label, path, contentHash: contentHash([hash, ...parts].join()), meshOf };
}

/** What to draw for an assembly; a part's own shape is rebuilt by the projection itself. */
function modelOf({ document, meshOf }: DrawingSource) {
  return document.assembly && meshOf ? assembleModel(document.assembly, meshOf) : undefined;
}

/** The source's parts list, both as the table shows it and as balloons look numbers up in it. */
function partsListOf({ document, label, meshOf }: DrawingSource): { rows: string[][]; items?: DrawingItem[] } {
  const lines: BomLine[] = document.assembly
    ? billOfMaterials(document.assembly.components, (id) => {
        const mesh = meshOf?.(id);
        return (mesh && partOf(mesh)?.material) ?? null;
      })
    : [{ partName: document.name || label, material: materialOf(document), quantity: 1, componentIds: [] }];
  return {
    rows: [
      ["ITEM", "PART NAME", "MATERIAL", "QTY"],
      ...lines.map(({ partName, material, quantity }, index) => [`${index + 1}`, partName, material ?? "—", `${quantity}`]),
    ],
    items: document.assembly
      ? lines.map(({ partName, componentIds }) => ({ partName, componentIds }))
      : undefined,
  };
}

/** The sheet's item numbers and its Bill of Materials, if it has one, read again together:
 * a balloon and the table must never disagree. */
function refreshedPartsList(sheet: DrawingSheetData, source: DrawingSource): Pick<DrawingSheetData, "items" | "tables"> {
  const { rows, items } = partsListOf(source);
  return { items, tables: sheet.tables?.map((table) => (table.kind === "bom" ? { ...table, rows } : table)) };
}

/**
 * Reads whatever Part or Assembly file a Drawing's `sourcePart` points to — silently under Tauri when
 * a real path was captured, or by re-prompting with the file picker in the browser (or if
 * the part was never picked, e.g. `null` `sourcePart`, which every caller here already
 * guards against before calling this). Shared by Update Views and by creating a new
 * Section view, both of which need the referenced part's real geometry again.
 */
export async function readSourcePart(
  sourcePart: NonNullable<DrawingSheetData["sourcePart"]>,
  promptMessage: string,
): Promise<DrawingSource | null> {
  let label = sourcePart.fileName;
  let path = sourcePart.path;
  let data: ArrayBuffer | undefined;
  if (path) {
    try {
      data = await readFileAtPath(path);
    } catch {
      // The file may have moved or its read approval expired when the app closed.
    }
  }
  if (!data) {
    useGeometryStore.getState().showToast(promptMessage, 4000);
    const picked = await openFile([EXTENSION, "json"]);
    if (!picked) return null;
    ({ name: label, path, data } = picked);
  }
  const text = new TextDecoder().decode(data);
  return sourceFromText(text, label, path);
}

/**
 * Re-reads the referenced part and refreshes every existing view's cached geometry in
 * place, keeping each view's own placement/scale — unlike Insert Model View, which lays
 * views out fresh.
 */
export async function runUpdateViews(): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();
  const { document } = useDocumentStore.getState();
  const sourcePart = document.drawing?.sourcePart;
  if (!sourcePart) {
    showToast("Insert a Model View first");
    return;
  }

  try {
    const source = await readSourcePart(sourcePart, `Pick ${sourcePart.fileName} again to update its views`);
    if (!source || !isCurrent()) return;
    const { document: partDocument, sketches, label, path, contentHash: onDiskHash } = source;
    const linkedPart = { fileName: label, path };

    const current = document.drawing;
    const hasStandardViews = current?.views.some((view) => !view.kind || view.kind === "standard");
    // The part file is byte-for-byte what these views were projected from, so a rebuild and
    // re-projection would reproduce the cache it already has — seconds of kernel work for a
    // guaranteed identical result. Re-stamp instead, which also clears the out-of-date
    // indicator for the honest case of a part file merely re-saved without changing.
    // Views from before balloons, or before annotations could follow the model, are redrawn
    // once to allow them.
    const complete = current?.views.every(
      (view) => view.places && (!partDocument.assembly || view.itemMap || (view.kind && view.kind !== "standard")),
    );
    if (current && hasStandardViews && complete && !hasOldViewDirections(current) && viewsMatchSource(current.sourceContentHash, onDiskHash)) {
      const sourceStamp = path ? (await statAtPath(path)) ?? undefined : undefined;
      if (!isCurrent()) return;
      useDocumentStore.getState().setDrawingSheet({ ...current, sourcePart: linkedPart, sourceStamp });
      showToast(`${label} is unchanged — views are already up to date`);
      return;
    }

    showToast("Updating views…", 15000);
    const sheet = document.drawing;
    if (!sheet) return;
    const refreshed = await refreshViews(sheet, { document: partDocument, sketches, assembled: modelOf(source) });
    if (!refreshed) {
      showToast(`${label} has no geometry to project`, 5000);
      return;
    }
    const turned = hasOldViewDirections(sheet);
    const redrawn = withDrawingViewPositions(sheet, refreshed.views);
    const placed = withDrawingViewPositions(redrawn, settleViews(sheet, redrawn, sheetFrame(sheet)));
    const { sheet: attached, lost } = reattachAnnotations(sheet, placed, turned);

    // Re-stamp the part file we just re-projected from: the new cache matches what is on
    // disk *now*, so the out-of-date indicator clears the moment the views are refreshed.
    const sourceStamp = path ? (await statAtPath(path)) ?? undefined : undefined;
    if (!isCurrent()) return;
    useDocumentStore.getState().setDrawingSheet({
      ...attached,
      ...refreshedPartsList(sheet, source),
      balloons: attached.balloons && reattachBalloons(attached.balloons, attached.views),
      mainDirection: refreshed.mainDirection,
      sourcePart: linkedPart,
      sourceStamp,
      sourceContentHash: onDiskHash,
    });
    const missing = lost > 0 ? `Marked red: ${lost} dimension${lost === 1 ? " or note whose place is" : "s or notes whose places are"} gone` : "";
    if (turned) {
      showToast(`Views now face the right way — check the details on them. ${missing}`.trim(), 9000);
    } else if (missing) {
      showToast(`Views updated. ${missing}`, 9000);
    } else {
      showToast("Views updated");
    }
  } catch (error) {
    showToast(`Update Views failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}

/**
 * Creates a Section view from `sourceView` (a standard view that looks straight at the
 * model — `isSquareView` is what restricts the pick to those) by cutting the referenced part
 * along a world-space plane derived from where the cut line sits.
 *
 * `localScreenPosition` is the cut line's position in `sourceView`'s own rendered
 * (screen, Y-down, unscaled) space — `SectionOverlay.tsx` owns the interactive line the
 * user actually dragged; this only needs its final value to convert once into a world
 * plane via `cutThroughLine`. Re-reads the source part the same way Update Views
 * does, since a section cut needs the real kernel shape, not the cached 2D paths.
 */
export async function runCreateSectionView(
  sourceView: DrawingViewData,
  orientation: ScreenAxis,
  localScreenPosition: number,
  flipped: boolean,
): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();
  const { document } = useDocumentStore.getState();
  const sourcePart = document.drawing?.sourcePart;
  if (!document.drawing || !sourcePart || needsUpdateFirst(document.drawing)) return;

  try {
    const source = await readSourcePart(sourcePart, `Pick ${sourcePart.fileName} again to create the section view`);
    if (!source || !isCurrent()) return;

    const originX = sourceView.originX ?? 0;
    const originY = sourceView.originY ?? 0;
    // Along the view's own axes: undo the screen's Y-down and add the view's origin back in.
    const at =
      orientation === "vertical" ? originX + localScreenPosition : originY + sourceView.height - localScreenPosition;
    const axes = viewAxes(sourceView.projection, document.drawing.mainDirection);
    const cut = cutThroughLine(axes, { orientation, at, keepIncreasing: !flipped });

    showToast("Creating section view…", 15000);
    const projected = await rebuildAndProjectSection(
      source.document,
      source.sketches,
      axes,
      cut,
      modelOf(source),
    );
    if (!projected) {
      showToast(`${source.label} has no geometry to project there`, 5000);
      return;
    }

    // Read the sheet fresh — the earlier `document` snapshot predates the file pick, so
    // anything created while it was open would make this count (and letter) stale.
    const sheet = useDocumentStore.getState().document.drawing;
    if (!sheet) return;
    const letter = nextDerivedLetter(sheet, "section");

    const newView: DrawingViewData = {
      id: crypto.randomUUID(),
      label: `SECTION ${letter}-${letter}`,
      projection: directionName(sectionAxes(axes, cut)),
      kind: "section",
      ...positionDerivedView(
        sourceView,
        { ...projected, scale: sourceView.scale },
        orientation === "vertical" ? "horizontal" : "vertical",
      ),
      scale: sourceView.scale,
      visiblePaths: projected.visiblePaths,
      hiddenPaths: projected.hiddenPaths,
      width: projected.width,
      height: projected.height,
      originX: projected.originX,
      originY: projected.originY,
      hatchPaths: projected.hatchPaths,
      itemMap: projected.itemMap,
      places: projected.places,
      section: {
        ...cut,
        sourceViewId: sourceView.id,
        baseProjection: sourceView.projection as Exclude<StandardProjectionKind, "iso">,
        orientation,
        localScreenPosition,
        letter,
      },
    };
    const link = alignmentLinkFor(newView, sheet.views);
    if (link) newView[link.axis] = link.coordinate;

    if (!isCurrent()) return;
    addWhereFree(sheet, newView, "Section view created", refreshedPartsList(sheet, source));
  } catch (error) {
    showToast(`Section view failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}

/**
 * Creates a Detail view: a magnified crop of `sourceView`'s own already-cached paths
 * within a circle (`cx`, `cy`, `radius`, in `sourceView`'s own rendered screen-space) —
 * see `DrawingSheet.tsx`'s `View` component for how `detailOf` drives the actual crop and
 * magnification at render time. No kernel work at all: this is a pure 2D operation on
 * geometry that's already been projected, so unlike a Section it needs no async rebuild.
 */
export function runCreateDetailView(sourceView: DrawingViewData, cx: number, cy: number, radius: number): void {
  const sheet = useDocumentStore.getState().document.drawing;
  if (!sheet) return;

  const letter = nextDerivedLetter(sheet, "detail");
  const scale = sourceView.scale * 2;

  const newView: DrawingViewData = {
    id: crypto.randomUUID(),
    label: `DETAIL ${letter}`,
    projection: sourceView.projection,
    kind: "detail",
    ...positionDerivedView(sourceView, { width: radius * 2, height: radius * 2, scale }, "horizontal"),
    scale,
    visiblePaths: sourceView.visiblePaths,
    hiddenPaths: sourceView.hiddenPaths,
    width: radius * 2,
    height: radius * 2,
    itemMap: sourceView.itemMap,
    places: sourceView.places,
    detailOf: { sourceViewId: sourceView.id, cx, cy, radius, sourceHeight: sourceView.height },
  };

  addWhereFree(sheet, newView, "Detail view created");
}

function nextDerivedLetter(sheet: DrawingSheetData, kind: DrawingViewData["kind"]): string {
  const count = sheet.views.filter((view) => view.kind === kind).length;
  return String.fromCharCode(65 + count);
}

/**
 * Creates a Crop view: a same-scale rectangular window into a source view's cached paths.
 * Unlike Detail, it is not magnified and uses a rectangular engineering crop boundary.
 */
export function runCreateCropView(
  sourceView: DrawingViewData,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const sheet = useDocumentStore.getState().document.drawing;
  if (!sheet) return;

  const crop = clampCropRegion(sourceView.width, sourceView.height, { x, y, width, height });
  const letter = nextDerivedLetter(sheet, "crop");

  const newView: DrawingViewData = {
    id: crypto.randomUUID(),
    label: `CROP ${letter}`,
    projection: sourceView.projection,
    kind: "crop",
    ...positionDerivedView(sourceView, { ...crop, scale: sourceView.scale }, "horizontal"),
    scale: sourceView.scale,
    visiblePaths: sourceView.visiblePaths,
    hiddenPaths: sourceView.hiddenPaths,
    width: crop.width,
    height: crop.height,
    originX: sourceView.originX,
    originY: sourceView.originY,
    threadPaths: sourceView.threadPaths,
    holeTargets: sourceView.holeTargets,
    itemMap: sourceView.itemMap,
    places: sourceView.places,
    cropOf: {
      sourceViewId: sourceView.id,
      ...crop,
      sourceHeight: sourceView.height,
      letter,
    },
  };

  addWhereFree(sheet, newView, "Crop view created");
}

/**
 * Creates a Broken view: the source geometry remains the same, but the middle band is
 * masked at render time so a long repetitive part can be shortened without rebuilding it.
 */
export function runCreateBrokenView(
  sourceView: DrawingViewData,
  orientation: ScreenAxis,
  start: number,
  end: number,
): void {
  const sheet = useDocumentStore.getState().document.drawing;
  if (!sheet) return;

  const extent = orientation === "vertical" ? sourceView.width : sourceView.height;
  const { start: bandStart, end: bandEnd } = clampBrokenBand(extent, start, end);
  const letter = nextDerivedLetter(sheet, "broken");
  const newView: DrawingViewData = {
    id: crypto.randomUUID(),
    label: `BROKEN ${letter}`,
    projection: sourceView.projection,
    kind: "broken",
    ...positionDerivedView(sourceView, sourceView, "horizontal"),
    scale: sourceView.scale,
    visiblePaths: sourceView.visiblePaths,
    hiddenPaths: sourceView.hiddenPaths,
    width: sourceView.width,
    height: sourceView.height,
    originX: sourceView.originX,
    originY: sourceView.originY,
    threadPaths: sourceView.threadPaths,
    holeTargets: sourceView.holeTargets,
    itemMap: sourceView.itemMap,
    places: sourceView.places,
    brokenOf: {
      sourceViewId: sourceView.id,
      orientation,
      start: bandStart,
      end: bandEnd,
      letter,
    },
  };

  addWhereFree(sheet, newView, "Broken view created");
}

/**
 * Creates an Auxiliary view by re-projecting the referenced part with a 30° (or user-set)
 * tilt from a Front/Top/Right source view. ISO is intentionally not offered as a base because
 * it has no single orthographic screen axis to use as the auxiliary reference.
 */
export async function runCreateAuxiliaryView(
  sourceView: DrawingViewData,
  tiltAxis: AuxiliaryTiltAxis,
  angle: number,
): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();
  const { document } = useDocumentStore.getState();
  const sourcePart = document.drawing?.sourcePart;
  if (!document.drawing || !sourcePart || sourceView.kind !== "standard" || sourceView.projection === "iso") return;
  if (needsUpdateFirst(document.drawing)) return;

  try {
    const source = await readSourcePart(sourcePart, `Pick ${sourcePart.fileName} again to create the auxiliary view`);
    if (!source || !isCurrent()) return;

    showToast("Creating auxiliary view…", 15000);
    const projected = await rebuildAndProjectAuxiliary(
      source.document,
      source.sketches,
      viewAxes(sourceView.projection, document.drawing.mainDirection),
      tiltAxis,
      angle,
      modelOf(source),
    );
    if (!projected) {
      showToast(`${source.label} has no geometry to project`, 5000);
      return;
    }

    const sheet = useDocumentStore.getState().document.drawing;
    if (!sheet) return;
    const letter = nextDerivedLetter(sheet, "auxiliary");
    const newView: DrawingViewData = {
      id: crypto.randomUUID(),
      label: `AUXILIARY ${letter}`,
      projection: sourceView.projection,
      kind: "auxiliary",
      ...positionDerivedView(
        sourceView,
        { ...projected, scale: sourceView.scale },
        tiltAxis === "horizontal" ? "vertical" : "horizontal",
      ),
      scale: sourceView.scale,
      ...projected,
      auxiliaryOf: {
        sourceViewId: sourceView.id,
        baseProjection: sourceView.projection as Exclude<StandardProjectionKind, "iso">,
        tiltAxis,
        angle,
        letter,
      },
    };

    if (!isCurrent()) return;
    addWhereFree(sheet, newView, "Auxiliary view created", refreshedPartsList(sheet, source));
  } catch (error) {
    showToast(`Auxiliary view failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}

/**
 * Creates a Projected View in `target`'s direction from `sourceView` — the direction comes
 * from `ProjectedViewOverlay.tsx`'s own cardinal-arrow/Iso-corner pick
 * (`drawingViewLayout.ts`'s `projectableDirections`), not an auto-picked "next logical
 * projection"; there is a real drag-to-direction choice before this ever runs. Re-derives
 * *every* placed standard view's position from Front (`repositionStandardViews`, via
 * `addDrawingView`) rather than just placing the new one relative to `sourceView` — keeps
 * the whole associated set internally consistent even if `sourceView` itself wasn't Front.
 * Re-reads the source part and re-projects every direction the same way Update Views does,
 * since only the views already placed have cached paths — an unplaced projection has none.
 */
export async function runCreateProjectedView(
  sourceView: DrawingViewData,
  target: StandardProjectionKind,
): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();
  const sheet = useDocumentStore.getState().document.drawing;
  const sourcePart = sheet?.sourcePart;
  if (!sheet || !sourcePart || sourceView.kind !== "standard" || needsUpdateFirst(sheet)) return;

  try {
    const source = await readSourcePart(sourcePart, `Pick ${sourcePart.fileName} again to create the projected view`);
    if (!source || !isCurrent()) return;

    showToast("Creating projected view…", 15000);
    const projected = await rebuildAndProjectPart(source.document, source.sketches, modelOf(source), sheet.mainDirection);
    if (!projected) {
      showToast(`${source.label} has no geometry to project`, 5000);
      return;
    }

    const targetGeometry = projected.views[target];
    const scale = sourceView.scale;

    const newView: DrawingViewData = {
      id: crypto.randomUUID(),
      label: target.toUpperCase(),
      projection: target,
      kind: "standard",
      // Placeholder position — `repositionStandardViews` below overwrites this (and every
      // other placed standard view's own position) immediately after insertion.
      x: sourceView.x,
      y: sourceView.y,
      scale,
      visiblePaths: targetGeometry.visiblePaths,
      hiddenPaths: targetGeometry.hiddenPaths,
      width: targetGeometry.width,
      height: targetGeometry.height,
      originX: targetGeometry.originX,
      originY: targetGeometry.originY,
      threadPaths: targetGeometry.threadPaths,
      holeTargets: targetGeometry.holeTargets,
      itemMap: targetGeometry.itemMap,
      places: targetGeometry.places,
    };

    if (!isCurrent()) return;
    useDocumentStore.getState().addDrawingView(newView, refreshedPartsList(sheet, source));
    useDrawingToolStore.getState().resetPicking();
    showToast(`${target.toUpperCase()} view projected`);
  } catch (error) {
    showToast(`Projected View failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}

/** Below the current bounding box of every view already on the sheet, left-aligned to the
 * same margin `layoutViews` starts from — where both new table commands park their result,
 * since neither has a meaningful "near this geometry" anchor the way an annotation's pick
 * does. */
function tablePlacement(sheet: DrawingSheetData): { x: number; y: number } {
  const viewsBottom = sheet.views.reduce(
    (max, view) => Math.max(max, view.y + (view.height * view.scale) / 2),
    SHEET_MARGIN,
  );
  return { x: SHEET_MARGIN, y: viewsBottom + VIEW_GAP };
}

/**
 * Inserts a Hole Table: one row per Hole Wizard feature actually built in the referenced
 * part (suppressed or rolled-back ones excluded, matching the rest of the app's own "the
 * rollback bar is the truth" convention), ordinate-referenced from its own sketch's origin
 * — a hole's placement points live in sketch-local (x, y), the same datum a real ordinate
 * hole table measures from (ASME Y14.5's own "from a common datum" callout, here just the
 * sketch's own zero rather than a separately picked one, since a hole's sketch has no other
 * meaningful origin).
 */
export async function runInsertHoleTable(): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();
  const { document: activeDocument } = useDocumentStore.getState();
  const sheet = activeDocument.drawing;
  const sourcePart = sheet?.sourcePart;
  if (!sheet || !sourcePart) {
    showToast("Insert a Model View first");
    return;
  }

  try {
    const source = await readSourcePart(sourcePart, `Pick ${sourcePart.fileName} again to build the hole table`);
    if (!source || !isCurrent()) return;

    const { document: partDocument, sketches } = source;
    if (partDocument.assembly) {
      showToast("A hole table needs a drawing of a single part", 5000);
      return;
    }
    const holeFeatures = partDocument.features
      .slice(0, partDocument.rollbackIndex)
      .filter((feature) => feature.kind === "hole" && !feature.suppressed);

    if (holeFeatures.length === 0) {
      showToast(`${source.label} has no holes to list`, 4000);
      return;
    }

    const rows: string[][] = [["HOLE", "X", "Y", "SIZE", "TYPE"]];
    let index = 1;
    for (const feature of holeFeatures) {
      const sketch = sketches[feature.parents[0]];
      if (!sketch) continue;
      const pointIds = sketch.entities
        .filter((entity): entity is PointEntity => entity.kind === "point")
        .map((entity) => entity.at);
      for (const pointId of pointIds) {
        const point = sketch.points.find((candidate) => candidate.id === pointId);
        if (!point) continue;
        const size = feature.parameters.holeSize ?? (feature.parameters.radius ? `⌀${(feature.parameters.radius * 2).toFixed(1)}` : "—");
        const type = feature.parameters.holeType ?? "simple";
        rows.push([`H${index}`, point.x.toFixed(2), point.y.toFixed(2), size, type]);
        index += 1;
      }
    }

    if (rows.length === 1) {
      showToast(`${source.label}'s holes have no placement points to list`, 4000);
      return;
    }

    const { x, y } = tablePlacement(sheet);
    useDocumentStore.getState().addDrawingTable({ kind: "hole", title: "HOLE TABLE", x, y, rows });
    showToast("Hole table inserted");
  } catch (error) {
    showToast(`Hole Table failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}

/**
 * Inserts a Bill of Materials: one line per distinct part of an assembly with how many times
 * it is used, or a single line for a drawing of one part. Running it again refreshes the
 * table already on the sheet, where it stands.
 */
export async function runInsertBomTable(): Promise<void> {
  const { showToast } = useGeometryStore.getState();
  const isCurrent = captureDrawingCommand();
  const { document: activeDocument } = useDocumentStore.getState();
  const sheet = activeDocument.drawing;
  const sourcePart = sheet?.sourcePart;
  if (!sheet || !sourcePart) {
    showToast("Insert a Model View first");
    return;
  }

  try {
    const source = await readSourcePart(sourcePart, `Pick ${sourcePart.fileName} again to build the BOM`);
    if (!source || !isCurrent()) return;

    const { document, label, meshOf } = source;
    const { rows, items } = partsListOf(source);
    if (rows.length === 1) {
      showToast(`${label} has no components to list`, 4000);
      return;
    }

    const unread = document.assembly && meshOf ? placeParts(document.assembly, meshOf).missing : [];
    const note = unread.length > 0 ? ` — materials of ${unread.join(", ")} unknown, their files can't be read` : "";

    if (sheet.tables?.some((table) => table.kind === "bom")) {
      useDocumentStore.getState().setDrawingSheet({ ...sheet, ...refreshedPartsList(sheet, source) });
      showToast(`BOM table updated${note}`, note ? 7000 : undefined);
    } else {
      const table = { kind: "bom", title: "BILL OF MATERIALS", ...tablePlacement(sheet), rows } as const;
      useDocumentStore.getState().addDrawingTable(table, items);
      showToast(`BOM table inserted${note}`, note ? 7000 : undefined);
    }
  } catch (error) {
    showToast(`BOM Table failed: ${error instanceof Error ? error.message : "unknown error"}`, 6000);
  }
}
