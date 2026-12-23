import { create } from "zustand";

import { DEFAULT_PROJECTION_METHOD, moveAlignedViews, repositionStandardViews } from "@/commands/drawingViewLayout";
import { settleViews } from "@/commands/freePlace";
import type {
  AssemblyComponent,
  AssemblyMate,
  CadDocument,
  ComponentTransform,
  DocumentKind,
  DrawingDatumData,
  DrawingDimensionData,
  DrawingGdtData,
  DrawingBalloonData,
  DrawingHoleCalloutData,
  DrawingItem,
  DrawingNoteData,
  DrawingOrdinateChainData,
  DrawingSheetData,
  DrawingSurfaceFinishData,
  DrawingTableData,
  DrawingViewData,
  DrawingWeldData,
  Feature,
  FeatureKind,
  FeatureParameters,
  ProjectionMethod,
  Sensor,
} from "@/types/document";
import type { UnitSystemId } from "@/types/ui";

import { highestIdSuffix } from "@/utils/idSuffix";

import { FEATURE_CATALOG } from "./featureCatalog";
import { sheetFrame } from "./sheetFrame";
import { withDrawingViewPositions } from "./drawingViewMovement";
import { DEFAULT_SHEET_FORMAT_ID, DEFAULT_TITLE_BLOCK_VALUES_SEED } from "./templateStore";

/** Ids of the default planes, shared with the viewport so tree and 3D selection agree. */
export const DEFAULT_PLANE_IDS = ["plane-front", "plane-top", "plane-right"] as const;

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

/** Applies `update` to one assembly component, returning the same document object when
 * nothing changes so `commit` records no history entry for a no-op. */
function mapComponent(
  document: CadDocument,
  id: string,
  update: (component: AssemblyComponent) => AssemblyComponent,
): CadDocument {
  const components = document.assembly?.components;
  if (!components) return document;
  let changed = false;
  const next = components.map((component) => {
    if (component.id !== id) return component;
    const updated = update(component);
    if (updated !== component) changed = true;
    return updated;
  });
  return changed ? { ...document, assembly: { ...document.assembly, components: next } } : document;
}

/** Puts components where a solve placed them; the same document when nothing moved. */
function placeComponents(document: CadDocument, transforms: ReadonlyMap<string, ComponentTransform>): CadDocument {
  if (!document.assembly || transforms.size === 0) return document;
  const components = document.assembly.components.map((component) => {
    const transform = transforms.get(component.id);
    return transform && !component.grounded ? { ...component, transform } : component;
  });
  return { ...document, assembly: { ...document.assembly, components } };
}

/** Raises the shared id counter to at least `atLeast`, never lowers it — called from
 * `restoreSession` whenever a document becomes the active one (Open, autosave restore, or
 * switching tabs; see `workspaceStore.ts`'s `applySession`), seeded from that document's
 * own highest existing id (`highestIdSuffix`). Without this, the counter stays wherever
 * this session's own feature/dimension/... creation last left it — 0 on a fresh app
 * launch — so the very next `nextId()` call can mint an id that collides with one the
 * just-opened document already uses, silently overwriting that feature/entity. */
function seedDocumentIdCounter(atLeast: number): void {
  if (atLeast > idCounter) idCounter = atLeast;
}

function createDefaultFeatures(): Feature[] {
  const base = { suppressed: false, isDefault: true, parents: [], parameters: {} };

  return [
    { ...base, id: "annotations", kind: "annotations", name: "Annotations" },
    { ...base, id: "material", kind: "material", name: "Material <not specified>" },
    { ...base, id: "plane-front", kind: "plane", name: "Front Plane" },
    { ...base, id: "plane-top", kind: "plane", name: "Top Plane" },
    { ...base, id: "plane-right", kind: "plane", name: "Right Plane" },
    { ...base, id: "origin", kind: "origin", name: "Origin" },
  ];
}

/**
 * Builds a fresh document of the given kind, named by the caller.
 *
 * `workspaceStore.ts` is what actually picks `name` (scanning every open tab so two open
 * Parts don't both land on "Part1") and calls this for every new tab — New Document, Open,
 * and Restore Autosave alike. A Part gets the usual reference-geometry starter features; a
 * Drawing has no feature history of its own (see `DrawingSheetData`'s own doc comment in
 * `types/document.ts`) so it starts with none and an empty sheet instead.
 */
export function createDocument(kind: DocumentKind, name: string): CadDocument {
  if (kind === "drawing") {
    return {
      id: nextId("doc"),
      name,
      kind,
      features: [],
      rollbackIndex: 0,
      variables: {},
      sensors: [],
      drawing: {
        sourcePart: null,
        views: [],
        sheetFormatId: DEFAULT_SHEET_FORMAT_ID,
        titleBlockValues: { ...DEFAULT_TITLE_BLOCK_VALUES_SEED },
      },
    };
  }

  // An Assembly keeps the same origin planes as a Part (its own frame, shown in the tree
  // and viewport) plus an empty component list.
  const features = createDefaultFeatures();
  return {
    id: nextId("doc"),
    name,
    kind,
    features,
    rollbackIndex: features.length,
    variables: {},
    sensors: [],
    ...(kind === "assembly" ? { assembly: { components: [] } } : {}),
  };
}

/**
 * Picks the next free name for a kind, e.g. "Boss-Extrude3".
 *
 * Numbering scans the existing names rather than keeping a counter, so deleting
 * "Boss-Extrude2" and adding another reuses the gap — which is what users expect and
 * what avoids ever-climbing numbers in a long editing session.
 */
function nextFeatureName(features: Feature[], kind: FeatureKind): string {
  const { namePrefix } = FEATURE_CATALOG[kind];
  const taken = new Set(features.map((feature) => feature.name));

  for (let index = 1; ; index += 1) {
    const candidate = `${namePrefix}${index}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

/** How many default features every document starts with — the rollback floor. */
const DEFAULT_FEATURE_COUNT = createDefaultFeatures().length;

/** An open feature create/edit session — see `DocumentStore.featureEdit`. */
export interface FeatureEditSession {
  featureId: string;
  /** True while the session belongs to a feature that was created by opening it, which is
   * what makes Cancel remove the feature rather than just revert its parameters. */
  isNew: boolean;
}

/** Kinds that never open a session of their own: a sketch is edited in the sketch editor,
 * which is its own session with its own undo stack and its own Exit (`sketchStore.ts`). */
const SESSIONLESS_KINDS: ReadonlySet<FeatureKind> = new Set<FeatureKind>(["sketch"]);

const HISTORY_LIMIT = 30;

interface DocumentStore {
  document: CadDocument;
  selectedFeatureIds: string[];
  unitSystem: UnitSystemId;

  past: CadDocument[];
  future: CadDocument[];

  addFeature: (kind: FeatureKind, parameters?: FeatureParameters, parents?: string[], name?: string) => string;
  setFeatureErrors: (errors: Record<string, string>) => void;
  renameFeature: (id: string, name: string) => void;
  deleteFeature: (id: string) => void;
  toggleSuppressed: (id: string) => void;
  updateParameters: (id: string, parameters: FeatureParameters) => void;
  /** Reassigns which sketch (or other parent feature) a feature consumes at a given
   * `parents` index — e.g. picking a different profile sketch for an Extrude after it was
   * created with the wrong one, or none at all. `PropertyManager.tsx`'s own "Profile
   * Sketch" picker is the only caller. */
  setFeatureParent: (id: string, index: number, parentId: string) => void;

  /** Inspect ▸ Equations. Renaming (deleting the old key, setting the new one) is the
   * caller's job — this only ever touches one name at a time. */
  setVariable: (name: string, value: number) => void;
  deleteVariable: (name: string) => void;

  /** Inspect ▸ Sensors. `addSensor` returns the new id the way `addFeature` does, so the
   * panel that just created a row can address it immediately (e.g. to focus its name field). */
  addSensor: (sensor: Omit<Sensor, "id" | "lastStatus">) => string;
  updateSensor: (id: string, changes: Partial<Omit<Sensor, "id">>) => void;
  deleteSensor: (id: string) => void;
  /**
   * Records a sensor's latest evaluated pass/fail — called after every rebuild, not by the
   * user, so (unlike `updateSensor`) it bypasses `commit()`: a recalculated status is not
   * an edit worth an undo step, and at one call per rebuild it would otherwise crowd real
   * edits out of the capped undo history within a few rebuilds.
   */
  setSensorStatus: (id: string, status: Sensor["lastStatus"]) => void;
  /** Records where a rebuild found the reference planes that follow a face. Like a sensor's
   * status this is a consequence of an edit, not one of its own, so it takes no undo step. */
  setPlaneFrames: (frames: Record<string, NonNullable<FeatureParameters["frame"]>>) => void;

  setRollbackIndex: (index: number) => void;
  rollbackToBefore: (id: string) => void;
  rollForwardOne: () => void;
  rollBackOne: () => void;
  rollToEnd: () => void;

  /**
   * Arms a pointer-drag gesture on the Drawing sheet — the sheet container calls this on
   * pointer-down (capture phase) and `endDragEdit` on pointer-up. The gesture's first
   * *changing* `commit()` snapshots the pre-gesture document as the single undo entry for
   * the whole drag; every later frame of the same gesture applies without a fresh entry.
   * Without this, a view/label drag fires `moveDrawingView`/`updateDrawingNote` per
   * pointermove, and one drag evicts everything before it from the capped history — the
   * same class of bug `sketchStore.ts`'s own `beginDrag` exists to prevent for point
   * drags. Arming is lazy (nothing is pushed until a frame actually changes something),
   * so a plain click that never drags leaves the history untouched.
   */
  beginDragEdit: () => void;
  /** Ends the gesture — discards the armed snapshot if no frame ever changed anything. */
  endDragEdit: () => void;

  /**
   * The feature currently being created or edited, or null when nothing is.
   *
   * One session model for every feature on every surface: creating a feature from the
   * ribbon opens a session on it (`isNew`), selecting an existing one and changing anything
   * opens a session on that (`isNew: false`), and `PropertyManager.tsx`'s own action bar is
   * the single place that ends it — OK keeps the result, Cancel restores the document to
   * exactly what it was when the session opened (which removes a just-created feature), and
   * Suppress/Delete are the same two buttons everywhere. Before this, every keystroke in the
   * property panel was its own undo step and there was no way to back out of a feature at
   * all except deleting it by hand.
   *
   * A session collapses every change inside it into a *single* undo step (the same
   * mechanism `beginDragEdit` uses for one pointer-drag), so undoing after OK undoes the
   * whole feature, not the last digit typed into one of its fields.
   */
  featureEdit: FeatureEditSession | null;
  /** Opens a session on an existing feature — idempotent, and a no-op for default
   * reference geometry, which has nothing to edit. */
  beginFeatureEdit: (id: string) => void;
  /** Ends the open session: `"commit"` keeps the document as it stands, `"cancel"` restores
   * the pre-session document and drops the session's own undo entry, so a cancelled edit
   * leaves no trace in the history either. */
  endFeatureEdit: (outcome: "commit" | "cancel") => void;

  selectFeature: (id: string | null, additive?: boolean) => void;
  clearSelection: () => void;

  /**
   * Screen position of the 3D viewport's right-click menu, or null when it is closed.
   *
   * Opened from a plane or the solid body inside the react-three-fiber scene, but rendered
   * as a plain DOM overlay outside the Canvas — same reasoning as the sketch canvas's own
   * context menu (see `SketchContextMenu.tsx`): `ReactDOM.createPortal` does not safely
   * escape r3f's reconciler, so the menu component needs to read this from a store instead
   * of being rendered directly by the component that opens it.
   */
  contextMenu: { x: number; y: number } | null;
  openContextMenu: (x: number, y: number) => void;

  /**
   * Whether the New Document type picker (Part / Assembly / Drawing) is open. Lives here
   * rather than as local state in whichever component happens to trigger it, since "New"
   * is dispatched through `commandRegistry.ts`'s `runCommand` from several places at once
   * (the ribbon's Document group, the File menu) — same reasoning as `contextMenu` above.
   */
  newDocumentDialogOpen: boolean;
  openNewDocumentDialog: () => void;
  closeNewDocumentDialog: () => void;
  closeContextMenu: () => void;

  renameDocument: (name: string) => void;
  setUnitSystem: (unitSystem: UnitSystemId) => void;
  /** Replaces a Drawing document's whole sheet — `commands/drawingCommands.ts`'s Insert
   * Model View and Update Views, the only things that ever touch `CadDocument.drawing`. */
  setDrawingSheet: (drawing: DrawingSheetData) => void;

  /** Adds a component referencing a saved Part file and returns its id. The first
   * component of an assembly is grounded. It starts at `position`, or the origin. A no-op
   * (returning null) unless the active document is an Assembly. */
  addComponent: (
    source: AssemblyComponent["source"],
    baseName: string,
    position?: ComponentTransform["position"],
  ) => string | null;
  /** Moves/rotates one component. Ignored for a grounded component. Inside a
   * `beginDragEdit` gesture (the viewport gizmo) a whole drag is one undo step. */
  setComponentTransform: (id: string, transform: ComponentTransform) => void;
  /** Patches a component's name/grounded/suppressed flags or its source file (Relink). */
  updateComponent: (
    id: string,
    patch: Partial<Pick<AssemblyComponent, "name" | "grounded" | "suppressed" | "source">>,
  ) => void;
  removeComponent: (id: string) => void;
  /** Moves several components as one undo step — a drag that others follow. */
  setComponentTransforms: (transforms: ReadonlyMap<string, ComponentTransform>) => void;
  /** Replaces the mate list and moves components to where it puts them, as one undo step. */
  setMates: (mates: AssemblyMate[], transforms: ReadonlyMap<string, ComponentTransform>) => void;
  /** Moves components because a part they are mated to changed. A consequence of an edit in
   * another document, so it takes no undo step. */
  settleComponents: (transforms: ReadonlyMap<string, ComponentTransform>) => void;

  /** Patches one placed view (drag repositioning, or any other single-view edit) without
   * the caller needing the rest of `drawing` in hand — a no-op if the active document
   * isn't a Drawing or has no view with that id. */
  updateDrawingView: (id: string, patch: Partial<Omit<DrawingViewData, "id">>) => void;
  /** Constrains a linked view's drag, follows source movement through linked descendants,
   * and shifts each affected view's bound annotations by its own delta. An optional
   * alignment change lets re-link snap and restore the lock in one undo step. */
  moveDrawingView: (id: string, x: number, y: number, alignment?: { alignmentUnlocked: boolean }) => void;
  /** Relayouts the standard set and linked descendants, with their annotations, in one step. */
  layoutDrawingViews: (method: ProjectionMethod) => void;
  deleteDrawingView: (id: string) => void;
  /** `refreshed` is what else reading the source for the view has brought up to date. */
  addDrawingView: (view: DrawingViewData, refreshed?: Pick<DrawingSheetData, "items" | "tables">) => void;
  addDrawingNote: (note: Omit<DrawingNoteData, "id">) => string;
  updateDrawingNote: (id: string, patch: Partial<Omit<DrawingNoteData, "id">>) => void;
  deleteDrawingNote: (id: string) => void;

  /** `annotation.smart-dimension`'s own data — see `DrawingDimensionData`'s doc comment. */
  addDrawingDimension: (dimension: Omit<DrawingDimensionData, "id">) => string;
  updateDrawingDimension: (id: string, patch: Partial<Omit<DrawingDimensionData, "id">>) => void;
  deleteDrawingDimension: (id: string) => void;

  /** `annotation.ordinate`'s own data. `addDrawingOrdinateChain` starts a new chain with its
   * first point already in it; `addOrdinatePoint` appends a further point to an existing
   * chain — the two-step "pick a datum, then any number of further points" flow
   * `drawingToolStore.ts`'s own `ordinateChainId` doc comment describes. */
  addDrawingOrdinateChain: (
    chain: Omit<DrawingOrdinateChainData, "id" | "points"> & {
      points: Omit<DrawingOrdinateChainData["points"][number], "id">[];
    },
  ) => string;
  addOrdinatePoint: (chainId: string, point: Omit<DrawingOrdinateChainData["points"][number], "id">) => void;
  deleteDrawingOrdinateChain: (id: string) => void;

  /** `annotation.datum`'s own data. */
  addDrawingDatum: (datum: Omit<DrawingDatumData, "id">) => string;
  updateDrawingDatum: (id: string, patch: Partial<Omit<DrawingDatumData, "id">>) => void;
  deleteDrawingDatum: (id: string) => void;

  /** `annotation.gdt`'s own data. */
  addDrawingGdt: (frame: Omit<DrawingGdtData, "id">) => string;
  updateDrawingGdt: (id: string, patch: Partial<Omit<DrawingGdtData, "id">>) => void;
  deleteDrawingGdt: (id: string) => void;

  /** `annotation.surface-finish`'s own data. */
  addDrawingSurfaceFinish: (finish: Omit<DrawingSurfaceFinishData, "id">) => string;
  updateDrawingSurfaceFinish: (id: string, patch: Partial<Omit<DrawingSurfaceFinishData, "id">>) => void;
  deleteDrawingSurfaceFinish: (id: string) => void;

  /** `annotation.weld`'s own data. */
  addDrawingWeld: (weld: Omit<DrawingWeldData, "id">) => string;
  updateDrawingWeld: (id: string, patch: Partial<Omit<DrawingWeldData, "id">>) => void;
  deleteDrawingWeld: (id: string) => void;

  /** `annotation.hole-callout`'s standards-aware leader data. */
  addDrawingHoleCallout: (callout: Omit<DrawingHoleCalloutData, "id">) => string;
  updateDrawingHoleCallout: (id: string, patch: Partial<Omit<DrawingHoleCalloutData, "id">>) => void;
  deleteDrawingHoleCallout: (id: string) => void;

  /** `annotation.balloon` and `annotation.auto-balloon`. Returns the new ids. */
  addDrawingBalloons: (balloons: Omit<DrawingBalloonData, "id">[]) => string[];
  updateDrawingBalloon: (id: string, patch: Partial<Omit<DrawingBalloonData, "id">>) => void;
  deleteDrawingBalloon: (id: string) => void;

  /** `table.bom`/`table.hole`'s own data. */
  addDrawingTable: (table: Omit<DrawingTableData, "id">, items?: DrawingItem[]) => string;
  updateDrawingTable: (id: string, patch: Partial<Omit<DrawingTableData, "id">>) => void;
  deleteDrawingTable: (id: string) => void;

  /**
   * Replaces the whole document — Open, loading a saved file. Bypasses `commit()`
   * deliberately: this is a fresh start, not an edit to the document that was open before
   * it, so undoing it should not be possible, and the previous document's own undo history
   * would be meaningless applied to a different one anyway.
   */
  loadDocument: (document: CadDocument) => void;
  /**
   * Restores a previously snapshotted editing session verbatim — `workspaceStore.ts`'s own
   * tab switch, restoring the tab being switched *to*. Unlike `loadDocument`, this keeps
   * `past`/`future` rather than wiping them: the tab being switched to already had its own
   * undo history before the user switched away from it, and losing that on every switch
   * would make Undo useless the moment more than one document is open.
   */
  restoreSession: (document: CadDocument, past: CadDocument[], future: CadDocument[], unitSystem: UnitSystemId) => void;

  undo: () => void;
  redo: () => void;
}

export const useDocumentStore = create<DocumentStore>((set, get) => {
  /**
   * The pre-gesture document of a pointer-drag currently in progress (`beginDragEdit`
   * until `endDragEdit`), or null outside a gesture — see `beginDragEdit`'s doc comment.
   * Closure state, not store state: it is transient gesture bookkeeping that nothing
   * renders, the same way `sketchStore.ts` keeps its own drag-gesture flags outside the
   * store.
   */
  let dragSnapshot: CadDocument | null = null;
  /** Whether a pointer-drag gesture is currently in progress at all — stays true for the
   * whole gesture, unlike `dragSnapshot`, which the first *changing* commit consumes. */
  let inDragGesture = false;

  /**
   * The document as it was when the open feature session started, or null outside a session
   * — what Cancel restores. Unlike `dragSnapshot` this is *not* consumed by the first
   * changing commit (Cancel can arrive at any point in the session); `editPushedHistory`
   * tracks that part separately.
   */
  let editSnapshot: CadDocument | null = null;
  /** Whether the open session has already pushed its single undo entry. */
  let editPushedHistory = false;

  const clearEditSession = () => {
    editSnapshot = null;
    editPushedHistory = false;
  };

  /**
   * Applies a change to the document and records the previous state for undo.
   *
   * Every mutation goes through here so history stays complete; selection and unit
   * changes deliberately do not, since undoing a click is surprising.
   *
   * Gesture-aware: inside an armed drag gesture the first *changing* commit records the
   * pre-gesture document as the gesture's single history entry and the gesture's later
   * frames apply without one, so a whole pointer-drag is one undo step. A feature
   * create/edit session (`beginFeatureEdit`) batches the same way, over a whole session
   * rather than a whole drag: typing "12.5" into a depth field is one undo step, not three.
   */
  const commit = (mutate: (document: CadDocument) => CadDocument) => {
    const { document, past } = get();
    const next = mutate(document);
    if (next === document) return;

    if (editSnapshot) {
      // Checked before the drag branch: a feature session and a sheet drag can never
      // legitimately overlap (a Drawing has no features), and the session is the one whose
      // Cancel has to be able to restore its snapshot afterwards.
      const pushSnapshot = !editPushedHistory;
      editPushedHistory = true;

      set({
        document: next,
        past: pushSnapshot ? [...past, editSnapshot].slice(-HISTORY_LIMIT) : past,
        future: [],
      });
      return;
    }

    if (inDragGesture) {
      // The pre-gesture document, or null once an earlier frame of this gesture already
      // consumed it — later frames of the same gesture push nothing.
      const snapshot = dragSnapshot;
      dragSnapshot = null;

      set({
        document: next,
        past: snapshot ? [...past, snapshot].slice(-HISTORY_LIMIT) : past,
        future: [],
      });
      return;
    }

    set({
      document: next,
      past: [...past, document].slice(-HISTORY_LIMIT),
      future: [],
    });
  };

  return {
    document: createDocument("part", "Part1"),
    selectedFeatureIds: [],
    unitSystem: "MMGS",
    past: [],
    future: [],

    addFeature: (kind, parameters, parents = [], name) => {
      const id = nextId(kind);
      const opensSession = !SESSIONLESS_KINDS.has(kind);

      // Creating a feature ends whatever session was open, the same way clicking another
      // feature does (OK semantics) — two sessions can never be open at once.
      if (get().featureEdit) get().endFeatureEdit("commit");

      if (opensSession) {
        editSnapshot = get().document;
        editPushedHistory = false;
      }

      commit((document) => {
        const feature: Feature = {
          id,
          kind,
          name: name || nextFeatureName(document.features, kind),
          suppressed: false,
          isDefault: false,
          parents,
          parameters: { ...FEATURE_CATALOG[kind].defaultParameters, ...parameters },
        };

        // New features land at the rollback bar, not at the end of the list — inserting
        // below a rolled-back bar is how history-based modellers let you edit mid-history.
        const features = [...document.features];
        features.splice(document.rollbackIndex, 0, feature);

        return { ...document, features, rollbackIndex: document.rollbackIndex + 1 };
      });

      set({
        selectedFeatureIds: [id],
        ...(opensSession ? { featureEdit: { featureId: id, isNew: true } } : {}),
      });
      return id;
    },

    /**
     * Records rebuild failures against their features.
     *
     * Written outside `commit` on purpose: a failed rebuild is a consequence of an edit,
     * not an edit itself, so it must not create an undo step of its own.
     */
    setFeatureErrors: (errors) =>
      set((state) => {
        const changed = state.document.features.some(
          (feature) => (feature.error ?? undefined) !== (errors[feature.id] ?? undefined),
        );
        if (!changed) return state;

        return {
          document: {
            ...state.document,
            features: state.document.features.map((feature) =>
              errors[feature.id]
                ? { ...feature, error: errors[feature.id] }
                : feature.error
                  ? { ...feature, error: undefined }
                  : feature,
            ),
          },
        };
      }),

    renameFeature: (id, name) => {
      const trimmed = name.trim();
      if (!trimmed) return;

      commit((document) => {
        const target = document.features.find((feature) => feature.id === id);
        if (!target || target.name === trimmed) return document;

        return {
          ...document,
          features: document.features.map((feature) =>
            feature.id === id ? { ...feature, name: trimmed } : feature,
          ),
        };
      });
    },

    deleteFeature: (id) => {
      commit((document) => {
        const index = document.features.findIndex((feature) => feature.id === id);
        if (index === -1 || document.features[index].isDefault) return document;

        // Anything built on the deleted feature goes with it, since a parametric child
        // cannot rebuild without its parent.
        const doomed = new Set([id]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const feature of document.features) {
            if (!doomed.has(feature.id) && feature.parents.some((parent) => doomed.has(parent))) {
              doomed.add(feature.id);
              changed = true;
            }
          }
        }

        const features = document.features.filter((feature) => !doomed.has(feature.id));
        const removedBeforeBar = document.features
          .slice(0, document.rollbackIndex)
          .filter((feature) => doomed.has(feature.id)).length;

        return {
          ...document,
          features,
          rollbackIndex: Math.min(document.rollbackIndex - removedBeforeBar, features.length),
        };
      });

      set((state) => ({
        selectedFeatureIds: state.selectedFeatureIds.filter((selected) => selected !== id),
      }));

      // Deleting the feature a session was open on ends it: there is nothing left to
      // confirm, and leaving the session armed would let a later Cancel resurrect it.
      if (get().featureEdit?.featureId === id) {
        clearEditSession();
        set({ featureEdit: null });
      }
    },

    toggleSuppressed: (id) => {
      commit((document) => ({
        ...document,
        features: document.features.map((feature) =>
          feature.id === id && !feature.isDefault
            ? { ...feature, suppressed: !feature.suppressed }
            : feature,
        ),
      }));
    },

    updateParameters: (id, parameters) => {
      commit((document) => ({
        ...document,
        features: document.features.map((feature) =>
          feature.id === id
            ? { ...feature, parameters: { ...feature.parameters, ...parameters } }
            : feature,
        ),
      }));
    },

    setFeatureParent: (id, index, parentId) => {
      commit((document) => ({
        ...document,
        features: document.features.map((feature) => {
          if (feature.id !== id) return feature;
          const parents = [...feature.parents];
          parents[index] = parentId;
          return { ...feature, parents };
        }),
      }));
    },

    setVariable: (name, value) => {
      commit((document) => ({
        ...document,
        variables: { ...document.variables, [name]: value },
      }));
    },
    deleteVariable: (name) => {
      commit((document) => {
        const variables = { ...document.variables };
        delete variables[name];
        return { ...document, variables };
      });
    },

    addSensor: (sensor) => {
      const id = nextId("sensor");
      commit((document) => ({
        ...document,
        sensors: [...(document.sensors ?? []), { ...sensor, id, lastStatus: null }],
      }));
      return id;
    },
    updateSensor: (id, changes) => {
      commit((document) => ({
        ...document,
        sensors: (document.sensors ?? []).map((sensor) =>
          sensor.id === id ? { ...sensor, ...changes } : sensor,
        ),
      }));
    },
    deleteSensor: (id) => {
      commit((document) => ({
        ...document,
        sensors: (document.sensors ?? []).filter((sensor) => sensor.id !== id),
      }));
    },
    setSensorStatus: (id, status) => {
      const { document } = get();
      const sensors = (document.sensors ?? []).map((sensor) =>
        sensor.id === id ? { ...sensor, lastStatus: status } : sensor,
      );
      set({ document: { ...document, sensors } });
    },

    setPlaneFrames: (frames) => {
      const { document } = get();
      const features = document.features.map((feature) => {
        const frame = frames[feature.id];
        return frame && feature.parameters.faceRef
          ? { ...feature, parameters: { ...feature.parameters, frame } }
          : feature;
      });
      set({ document: { ...document, features } });
    },

    setRollbackIndex: (index) => {
      commit((document) => {
        // The bar can never move above the default reference geometry.
        const clamped = Math.max(DEFAULT_FEATURE_COUNT, Math.min(index, document.features.length));
        return clamped === document.rollbackIndex ? document : { ...document, rollbackIndex: clamped };
      });
    },

    rollbackToBefore: (id) => {
      const { document } = get();
      const index = document.features.findIndex((feature) => feature.id === id);
      if (index !== -1) {
        get().setRollbackIndex(index);
      }
    },

    rollBackOne: () => get().setRollbackIndex(get().document.rollbackIndex - 1),
    rollForwardOne: () => get().setRollbackIndex(get().document.rollbackIndex + 1),
    rollToEnd: () => get().setRollbackIndex(get().document.features.length),

    beginDragEdit: () => {
      inDragGesture = true;
      dragSnapshot = get().document;
    },
    endDragEdit: () => {
      inDragGesture = false;
      dragSnapshot = null;
    },

    featureEdit: null,

    beginFeatureEdit: (id) => {
      const { featureEdit, document } = get();
      if (featureEdit?.featureId === id) return;

      const target = document.features.find((feature) => feature.id === id);
      if (!target || target.isDefault || SESSIONLESS_KINDS.has(target.kind)) return;

      // Leaving one feature for another confirms the first, matching what clicking away in
      // any other modeller does — never silently discarding work.
      if (featureEdit) get().endFeatureEdit("commit");

      editSnapshot = get().document;
      editPushedHistory = false;
      set({ featureEdit: { featureId: id, isNew: false }, selectedFeatureIds: [id] });
    },

    endFeatureEdit: (outcome) => {
      const snapshot = editSnapshot;
      const pushed = editPushedHistory;
      clearEditSession();

      if (outcome === "commit" || !snapshot) {
        set({ featureEdit: null });
        return;
      }

      // Cancel: back to the pre-session document, and drop the session's own history entry
      // — a cancelled edit is not something Undo should have to step through. `future` is
      // cleared for the same reason it is on any other edit: the redo chain belonged to a
      // document state that no longer exists.
      set((state) => ({
        document: snapshot,
        past: pushed ? state.past.slice(0, -1) : state.past,
        future: [],
        featureEdit: null,
        // Cancel also deselects — the PropertyManager equivalent of SolidWorks dismissing
        // the panel on Cancel: the panel drops to its empty state rather than lingering on
        // a feature whose session just ended (which would show disabled OK/Cancel and
        // fields whose next keystroke silently starts a *new* session).
        selectedFeatureIds: [],
      }));
    },

    selectFeature: (id, additive = false) => {
      // Selecting anything other than the feature being edited confirms that edit first, so
      // the session can never outlive the panel that shows it.
      const openSession = get().featureEdit;
      if (openSession && openSession.featureId !== id) get().endFeatureEdit("commit");

      if (id === null) {
        set({ selectedFeatureIds: [] });
        return;
      }

      set((state) => {
        if (!additive) {
          return { selectedFeatureIds: [id] };
        }
        return {
          selectedFeatureIds: state.selectedFeatureIds.includes(id)
            ? state.selectedFeatureIds.filter((selected) => selected !== id)
            : [...state.selectedFeatureIds, id],
        };
      });
    },

    clearSelection: () => {
      if (get().featureEdit) get().endFeatureEdit("commit");
      set({ selectedFeatureIds: [] });
    },

    contextMenu: null,
    openContextMenu: (x, y) => set({ contextMenu: { x, y } }),
    closeContextMenu: () => set({ contextMenu: null }),

    newDocumentDialogOpen: false,
    openNewDocumentDialog: () => set({ newDocumentDialogOpen: true }),
    closeNewDocumentDialog: () => set({ newDocumentDialogOpen: false }),

    renameDocument: (name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      commit((document) => (document.name === trimmed ? document : { ...document, name: trimmed }));
    },

    setUnitSystem: (unitSystem) => set({ unitSystem }),

    setDrawingSheet: (drawing) => commit((document) => ({ ...document, drawing })),

    addComponent: (source, baseName, position = [0, 0, 0]) => {
      const { document } = get();
      if (document.kind !== "assembly" || !document.assembly) return null;
      const components = document.assembly.components;
      const id = nextId("comp");
      const instance = components.filter((c) => c.name.startsWith(`${baseName}<`)).length + 1;
      const component: AssemblyComponent = {
        id,
        name: `${baseName}<${instance}>`,
        source,
        transform: { position, quaternion: [0, 0, 0, 1] },
        grounded: components.length === 0,
      };
      commit((current) => ({
        ...current,
        assembly: { ...current.assembly, components: [...(current.assembly?.components ?? []), component] },
      }));
      return id;
    },

    setComponentTransform: (id, transform) =>
      commit((document) => mapComponent(document, id, (c) => (c.grounded ? c : { ...c, transform }))),

    updateComponent: (id, patch) => commit((document) => mapComponent(document, id, (c) => ({ ...c, ...patch }))),

    removeComponent: (id) =>
      commit((document) => {
        const components = document.assembly?.components;
        if (!components?.some((c) => c.id === id)) return document;
        const mates = document.assembly?.mates?.filter(({ ends }) => ends.every((end) => end.componentId !== id));
        return {
          ...document,
          assembly: { components: components.filter((c) => c.id !== id), ...(mates ? { mates } : {}) },
        };
      }),

    setComponentTransforms: (transforms) => commit((document) => placeComponents(document, transforms)),

    setMates: (mates, transforms) =>
      commit((document) =>
        document.assembly
          ? placeComponents({ ...document, assembly: { ...document.assembly, mates } }, transforms)
          : document,
      ),

    settleComponents: (transforms) => {
      const { document } = get();
      const next = placeComponents(document, transforms);
      if (next !== document) set({ document: next });
    },

    updateDrawingView: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            views: document.drawing.views.map((view) => (view.id === id ? { ...view, ...patch } : view)),
          },
        };
      }),

    moveDrawingView: (id, x, y, alignment) =>
      commit((document) => {
        if (!document.drawing) return document;
        const drawing = document.drawing;
        const views = moveAlignedViews(drawing.views, id, x, y, alignment);
        if (views === drawing.views) return document;
        return { ...document, drawing: withDrawingViewPositions(drawing, views) };
      }),

    layoutDrawingViews: (method) =>
      commit((document) => {
        const drawing = document.drawing;
        if (!drawing) return document;
        const views = repositionStandardViews(drawing.views, method);
        if (views === drawing.views && drawing.projectionMethod === method) return document;
        return {
          ...document,
          drawing: { ...withDrawingViewPositions(drawing, views), projectionMethod: method },
        };
      }),

    deleteDrawingView: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            views: document.drawing.views.filter((view) => view.id !== id),
            // A number pointing at a view that isn't there means nothing.
            balloons: document.drawing.balloons?.filter((balloon) => balloon.parentViewId !== id),
          },
        };
      }),

    addDrawingView: (view, refreshed) =>
      commit((document) => {
        if (!document.drawing) return document;
        const drawing = { ...document.drawing, ...refreshed };
        const added = [...drawing.views, view];
        const views = view.kind === "standard"
          ? repositionStandardViews(added, drawing.projectionMethod ?? DEFAULT_PROJECTION_METHOD)
          : added;
        const laidOut = withDrawingViewPositions(drawing, views);
        const settled = settleViews(document.drawing, laidOut, sheetFrame(drawing));
        return { ...document, drawing: withDrawingViewPositions(laidOut, settled) };
      }),

    addDrawingNote: (note) => {
      const id = nextId("note");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, notes: [...(document.drawing.notes ?? []), { ...note, id }] },
        };
      });
      return id;
    },

    updateDrawingNote: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            notes: (document.drawing.notes ?? []).map((note) => (note.id === id ? { ...note, ...patch } : note)),
          },
        };
      }),

    deleteDrawingNote: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, notes: (document.drawing.notes ?? []).filter((note) => note.id !== id) },
        };
      }),

    addDrawingDimension: (dimension) => {
      const id = nextId("dim");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            dimensions: [...(document.drawing.dimensions ?? []), { ...dimension, id }],
          },
        };
      });
      return id;
    },

    updateDrawingDimension: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            dimensions: (document.drawing.dimensions ?? []).map((dimension) =>
              dimension.id === id ? { ...dimension, ...patch } : dimension,
            ),
          },
        };
      }),

    deleteDrawingDimension: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            dimensions: (document.drawing.dimensions ?? []).filter((dimension) => dimension.id !== id),
          },
        };
      }),

    addDrawingOrdinateChain: (chain) => {
      const id = nextId("ord");
      const points = chain.points.map((point) => ({ ...point, id: nextId("ordpt") }));
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            ordinateChains: [...(document.drawing.ordinateChains ?? []), { ...chain, points, id }],
          },
        };
      });
      return id;
    },

    addOrdinatePoint: (chainId, point) =>
      commit((document) => {
        if (!document.drawing) return document;
        const id = nextId("ordpt");
        return {
          ...document,
          drawing: {
            ...document.drawing,
            ordinateChains: (document.drawing.ordinateChains ?? []).map((chain) =>
              chain.id === chainId ? { ...chain, points: [...chain.points, { ...point, id }] } : chain,
            ),
          },
        };
      }),

    deleteDrawingOrdinateChain: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            ordinateChains: (document.drawing.ordinateChains ?? []).filter((chain) => chain.id !== id),
          },
        };
      }),

    addDrawingDatum: (datum) => {
      const id = nextId("datum");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, datums: [...(document.drawing.datums ?? []), { ...datum, id }] },
        };
      });
      return id;
    },

    updateDrawingDatum: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            datums: (document.drawing.datums ?? []).map((datum) => (datum.id === id ? { ...datum, ...patch } : datum)),
          },
        };
      }),

    deleteDrawingDatum: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, datums: (document.drawing.datums ?? []).filter((datum) => datum.id !== id) },
        };
      }),

    addDrawingGdt: (frame) => {
      const id = nextId("gdt");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, gdtFrames: [...(document.drawing.gdtFrames ?? []), { ...frame, id }] },
        };
      });
      return id;
    },

    updateDrawingGdt: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            gdtFrames: (document.drawing.gdtFrames ?? []).map((frame) =>
              frame.id === id ? { ...frame, ...patch } : frame,
            ),
          },
        };
      }),

    deleteDrawingGdt: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            gdtFrames: (document.drawing.gdtFrames ?? []).filter((frame) => frame.id !== id),
          },
        };
      }),

    addDrawingSurfaceFinish: (finish) => {
      const id = nextId("finish");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            surfaceFinishes: [...(document.drawing.surfaceFinishes ?? []), { ...finish, id }],
          },
        };
      });
      return id;
    },

    updateDrawingSurfaceFinish: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            surfaceFinishes: (document.drawing.surfaceFinishes ?? []).map((finish) =>
              finish.id === id ? { ...finish, ...patch } : finish,
            ),
          },
        };
      }),

    deleteDrawingSurfaceFinish: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            surfaceFinishes: (document.drawing.surfaceFinishes ?? []).filter((finish) => finish.id !== id),
          },
        };
      }),

    addDrawingWeld: (weld) => {
      const id = nextId("weld");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, welds: [...(document.drawing.welds ?? []), { ...weld, id }] },
        };
      });
      return id;
    },

    updateDrawingWeld: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            welds: (document.drawing.welds ?? []).map((weld) => (weld.id === id ? { ...weld, ...patch } : weld)),
          },
        };
      }),

    deleteDrawingWeld: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            welds: (document.drawing.welds ?? []).filter((weld) => weld.id !== id),
          },
        };
      }),

    addDrawingHoleCallout: (callout) => {
      const id = nextId("hole-callout");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            holeCallouts: [...(document.drawing.holeCallouts ?? []), { ...callout, id }],
          },
        };
      });
      return id;
    },

    updateDrawingHoleCallout: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            holeCallouts: (document.drawing.holeCallouts ?? []).map((callout) =>
              callout.id === id ? { ...callout, ...patch } : callout,
            ),
          },
        };
      }),

    deleteDrawingHoleCallout: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            holeCallouts: (document.drawing.holeCallouts ?? []).filter((callout) => callout.id !== id),
          },
        };
      }),

    addDrawingBalloons: (balloons) => {
      const added = balloons.map((balloon) => ({ ...balloon, id: nextId("balloon") }));
      commit((document) => {
        if (!document.drawing || added.length === 0) return document;
        return {
          ...document,
          drawing: { ...document.drawing, balloons: [...(document.drawing.balloons ?? []), ...added] },
        };
      });
      return added.map(({ id }) => id);
    },

    updateDrawingBalloon: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            balloons: document.drawing.balloons?.map((balloon) =>
              balloon.id === id ? { ...balloon, ...patch } : balloon,
            ),
          },
        };
      }),

    deleteDrawingBalloon: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            balloons: document.drawing.balloons?.filter((balloon) => balloon.id !== id),
          },
        };
      }),

    addDrawingTable: (table, items) => {
      const id = nextId("table");
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            ...(items && { items }),
            tables: [...(document.drawing.tables ?? []), { ...table, id }],
          },
        };
      });
      return id;
    },

    updateDrawingTable: (id, patch) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: {
            ...document.drawing,
            tables: (document.drawing.tables ?? []).map((table) => (table.id === id ? { ...table, ...patch } : table)),
          },
        };
      }),

    deleteDrawingTable: (id) =>
      commit((document) => {
        if (!document.drawing) return document;
        return {
          ...document,
          drawing: { ...document.drawing, tables: (document.drawing.tables ?? []).filter((table) => table.id !== id) },
        };
      }),

    loadDocument: (document) => {
      inDragGesture = false;
      dragSnapshot = null;
      clearEditSession();
      set({ document, past: [], future: [], selectedFeatureIds: [], contextMenu: null, featureEdit: null });
    },

    restoreSession: (document, past, future, unitSystem) => {
      inDragGesture = false;
      dragSnapshot = null;
      clearEditSession();
      seedDocumentIdCounter(highestIdSuffix(document));
      set({
        document,
        past,
        future,
        unitSystem,
        selectedFeatureIds: [],
        contextMenu: null,
        featureEdit: null,
      });
    },

    undo: () => {
      // A keyboard undo mid-drag ends the gesture: the drag's next frame becomes a fresh
      // edit against the restored document rather than being swallowed as a gesture frame.
      // Same for a feature session — the next edit starts a fresh undo step instead of
      // being folded into a session whose snapshot no longer matches the document.
      inDragGesture = false;
      dragSnapshot = null;
      clearEditSession();
      set({ featureEdit: null });
      const { past, document, future } = get();
      const previous = past[past.length - 1];
      if (!previous) return;

      set({
        document: previous,
        past: past.slice(0, -1),
        future: [document, ...future].slice(0, HISTORY_LIMIT),
      });
    },

    redo: () => {
      inDragGesture = false;
      dragSnapshot = null;
      clearEditSession();
      set({ featureEdit: null });
      const { past, document, future } = get();
      const [next, ...rest] = future;
      if (!next) return;

      set({
        document: next,
        past: [...past, document].slice(-HISTORY_LIMIT),
        future: rest,
      });
    },
  };
});

/* ------------------------------------------------------------------ selectors */

/** Features above the rollback bar, i.e. the ones a rebuild would evaluate. */
export function selectBuiltFeatures(state: DocumentStore): Feature[] {
  return state.document.features.slice(0, state.document.rollbackIndex);
}

export function selectRolledBackCount(state: DocumentStore): number {
  return state.document.features.length - state.document.rollbackIndex;
}

/** Selected plane, if exactly one default plane is selected — used to highlight it in 3D. */
export function selectSelectedPlaneId(state: DocumentStore): string | null {
  const [only] = state.selectedFeatureIds;
  if (state.selectedFeatureIds.length !== 1) return null;
  return (DEFAULT_PLANE_IDS as readonly string[]).includes(only) ? only : null;
}
