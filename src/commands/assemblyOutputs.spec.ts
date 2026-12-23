import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loadText, plateText } from "@/assembly/testParts";
import { DOCUMENT_FORMAT_VERSION } from "@/io/documentValidation";
import { openFile, readFileAtPath } from "@/io/files";
import { initKernel } from "@/kernel/occ";
import { activeTabIdNow, sourceKeyOf, useAssemblyStore } from "@/state/assemblyStore";
import { createDocument, useDocumentStore } from "@/state/documentStore";
import { useDrawingToolStore } from "@/state/drawingToolStore";
import { useGeometryStore } from "@/state/geometryStore";
import { checkIsCurrent, useInterferenceStore } from "@/state/interferenceStore";
import type { AssemblyData } from "@/types/document";

import {
  runCreateProjectedView,
  runInsertBomTable,
  runInsertModelView,
  runPlaceModelView,
  runUpdateViews,
} from "./drawingCommands";
import { autoBalloons, balloonNumber } from "./balloons";
import { closeInterferenceCheck, runInterferenceCheck } from "./interferenceCommands";

vi.mock("@/io/files", async (original) => ({
  ...(await original<typeof import("@/io/files")>()),
  openFile: vi.fn(),
  readFileAtPath: vi.fn(),
  statAtPath: vi.fn(async () => null),
}));

const store = () => useDocumentStore.getState();
const toast = () => useGeometryStore.getState().toast;

beforeAll(() => initKernel(), 30_000);

describe("Interference", () => {
  const source = { fileName: "Plate.mabucad", path: null };
  const insert = async (z: number, loaded = true) => {
    const id = store().addComponent(source, "Plate", [0, 0, z])!;
    if (loaded) {
      useAssemblyStore.getState().seedComponent(activeTabIdNow(), id, sourceKeyOf(source), await loadText(plateText(10)));
    }
    return id;
  };
  const check = () => useInterferenceStore.getState().check!;
  const current = () =>
    checkIsCurrent(check(), store().document.assembly!.components, useAssemblyStore.getState().tabs[activeTabIdNow()]!);

  beforeEach(() => {
    closeInterferenceCheck();
    store().loadDocument(createDocument("assembly", "Assembly1"));
  });

  it("lists every overlapping pair, and knows when it is out of date", async () => {
    const [a, b] = [await insert(0), await insert(6)];
    await insert(16); // stands exactly on the second
    await runInterferenceCheck();
    expect(check().running).toBe(false);
    expect(check().clashes.map((clash) => clash.between)).toEqual([[a, b]]);
    expect(current()).toBe(true);

    store().updateComponent(a, { grounded: false });
    expect(current()).toBe(true);
    store().setComponentTransform(b, { position: [0, 0, 6.5], quaternion: [0, 0, 0, 1] });
    expect(current()).toBe(false);
  });

  it("says which components it could not check, and skips suppressed ones", async () => {
    await insert(0);
    const b = await insert(5);
    await insert(5, false);
    store().updateComponent(b, { suppressed: true });
    await runInterferenceCheck();
    expect(useInterferenceStore.getState().check).toBeNull(); // only one part to check

    store().updateComponent(b, { suppressed: false });
    await runInterferenceCheck();
    expect(check().missing).toEqual(["Plate<3>"]);
    expect(check().clashes).toHaveLength(1);
  });

  it("stops when it is closed", async () => {
    await insert(0);
    await insert(5);
    const running = runInterferenceCheck();
    closeInterferenceCheck();
    await running;
    expect(useInterferenceStore.getState().check).toBeNull();
  });
});

describe("a drawing of an assembly", () => {
  const files: Record<string, string> = {};
  const at = (x: number, z: number) => ({ position: [x, 0, z], quaternion: [0, 0, 0, 1] });
  const component = (id: string, file: string, x: number, z: number, suppressed = false) => ({
    id,
    name: `${file}<${id}>`,
    source: { fileName: `${file}.mabucad`, path: `/parts/${file}.mabucad` },
    transform: at(x, z),
    grounded: id === "1",
    suppressed,
  });
  const saveAssembly = (components: object[]) => {
    files["/A.mabucad"] = JSON.stringify({
      formatVersion: DOCUMENT_FORMAT_VERSION,
      unitSystem: "MMGS",
      document: { ...createDocument("assembly", "A"), assembly: { components } as AssemblyData },
      sketches: {},
    });
  };
  const sheet = () => store().document.drawing!;
  const front = () => sheet().views[0]!;

  beforeEach(async () => {
    files["/parts/Plate.mabucad"] = plateText(10, { material: "Oceľ S235" });
    files["/parts/Block.mabucad"] = plateText(25);
    saveAssembly([
      component("1", "Plate", 0, 0),
      component("2", "Block", 0, 10),
      component("3", "Plate", 60, 0),
      component("4", "Plate", 500, 0, true),
    ]);
    vi.mocked(readFileAtPath).mockImplementation(async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error("not found");
      return new TextEncoder().encode(text).buffer as ArrayBuffer;
    });
    vi.mocked(openFile).mockImplementation(async () => ({
      name: "A.mabucad",
      path: "/A.mabucad",
      data: new TextEncoder().encode(files["/A.mabucad"]).buffer as ArrayBuffer,
    }));
    store().loadDocument(createDocument("drawing", "Drawing1"));
  });

  const insertView = async () => {
    await runInsertModelView();
    expect(useDrawingToolStore.getState().modelViewPicker, toast() ?? "").not.toBeNull();
    runPlaceModelView("front");
  };

  it("shows all its parts in place and lists them", async () => {
    await insertView();
    expect(front().width).toBeCloseTo(100, 3); // two 40 mm plates, 20 apart; the suppressed one left out
    expect(front().height).toBeCloseTo(40, 3);

    await runInsertBomTable();
    expect(sheet().tables![0]!.rows).toEqual([
      ["ITEM", "PART NAME", "MATERIAL", "QTY"],
      ["1", "Plate", "Oceľ S235", "2"],
      ["2", "Block", "—", "1"],
    ]);

    // Run again after a change: the same table, wherever it was dragged.
    store().updateDrawingTable(sheet().tables![0]!.id, { x: 123 });
    saveAssembly([component("1", "Plate", 0, 0), component("2", "Block", 0, 10)]);
    await runInsertBomTable();
    expect(sheet().tables).toHaveLength(1);
    expect(sheet().tables![0]!.x).toBe(123);
    expect(sheet().tables![0]!.rows[1]).toEqual(["1", "Plate", "Oceľ S235", "1"]);
  });

  it("updates its views when only a part has changed", async () => {
    await insertView();
    await runUpdateViews();
    expect(toast()).toMatch(/unchanged/);

    files["/parts/Plate.mabucad"] = plateText(10).replace(/"x":40/g, '"x":44');
    await runUpdateViews();
    expect(toast()).toBe("Views updated");
    expect(front().width).toBeCloseTo(104, 3);
  });

  const numbers = () => sheet().balloons!.map(({ componentId }) => balloonNumber(sheet().items, componentId));
  const addAll = () => {
    const { balloons, hidden } = autoBalloons(front(), sheet().items!, sheet().balloons ?? [], { width: 420, height: 297 });
    store().addDrawingBalloons(balloons);
    return { added: balloons.length, hidden };
  };

  it("numbers each part once, the same as the parts list does", async () => {
    await insertView();
    expect(addAll()).toEqual({ added: 2, hidden: 0 });
    expect(addAll()).toEqual({ added: 0, hidden: 0 });
    expect([...numbers()].sort()).toEqual([1, 2]);
    // The first plate lies behind the block, so the number goes to the other one.
    expect(sheet().balloons!.map(({ componentId }) => componentId).sort()).toEqual(["2", "3"]);

    // A part inserted before them shifts the list; a new view reads it for everything.
    await runInsertBomTable();
    files["/parts/Pin.mabucad"] = plateText(5);
    saveAssembly([component("9", "Pin", 0, 60), component("2", "Block", 0, 10), component("3", "Plate", 60, 0)]);
    await runCreateProjectedView(front(), "top");
    expect(sheet().tables![0]!.rows.map((row) => row[1])).toEqual(["PART NAME", "Pin", "Block", "Plate"]);
    expect([...numbers()].sort()).toEqual([2, 3]);
    // All of it one step back.
    store().undo();
    expect(sheet().views).toHaveLength(1);
    expect(sheet().tables![0]!.rows.map((row) => row[1])).toEqual(["PART NAME", "Plate", "Block"]);
  });

  it("keeps balloons on their parts when the assembly changes", async () => {
    await insertView();
    addAll();
    const on = (id: string) => sheet().balloons!.find(({ componentId }) => componentId === id)!;
    const before = { block: on("2"), plate: on("3") };

    // The second plate moves away; the block is replaced.
    files["/parts/Pin.mabucad"] = plateText(5);
    saveAssembly([component("1", "Plate", 0, 0), component("3", "Plate", 160, 0), component("4", "Pin", 0, 10)]);
    await runUpdateViews();
    expect(toast()).toBe("Views updated");
    expect(front().width).toBeCloseTo(200, 3);
    expect(on("3").anchorX).toBeGreaterThan(front().x + 60); // the plate now covers x 160–200
    expect(on("3").anchorX).not.toBe(before.plate.anchorX);
    expect(on("3").labelX).toBe(before.plate.labelX);
    expect(on("2")).toEqual(before.block);
    expect(balloonNumber(sheet().items, "3")).toBe(1);
    expect(balloonNumber(sheet().items, "2")).toBeNull();

    // They go along with their view, and away with it.
    store().moveDrawingView(front().id, front().x + 10, front().y);
    expect(on("3").labelX).toBeCloseTo(before.plate.labelX + 10, 6);
    store().deleteDrawingView(front().id);
    expect(sheet().balloons).toEqual([]);
  });

  it("redraws an unchanged assembly when its views can't be numbered yet", async () => {
    await insertView();
    store().setDrawingSheet({ ...sheet(), items: undefined, views: [{ ...front(), itemMap: undefined }] });
    await runUpdateViews();
    expect(toast()).toBe("Views updated");
    expect(addAll().added).toBe(2);
  });

  it("refuses to draw it with a part missing, but still lists every part", async () => {
    await insertView();
    const before = front();
    delete files["/parts/Block.mabucad"];
    await runUpdateViews();
    expect(toast()).toMatch(/Block<2> can't be read/);
    expect(front()).toEqual(before);

    await runInsertBomTable();
    expect(sheet().tables![0]!.rows[2]).toEqual(["2", "Block", "—", "1"]);
    expect(toast()).toMatch(/materials of Block<2> unknown/);
  });
});
