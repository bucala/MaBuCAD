import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { ribbonButton } from "./locators";
import { createRectangleSketch, extrudeCurrentSketch, saveDocumentAs } from "./partWorkflows";

/**
 * Assembly phase 1, end to end: save a real part, create an Assembly, insert the part
 * twice (first is grounded), move the second numerically, save, and reopen — where the
 * browser fallback has no path to re-read the part from, so the component shows as
 * missing until it is relinked.
 */

async function insertComponent(page: Page, partPath: string) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("ribbon").getByRole("tab", { name: "Assembly" }).click();
  await ribbonButton(page, "Insert Component").click();
  await (await chooser).setFiles(partPath);
}

test("an assembly places saved parts, moves one, and survives save/reopen", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  const partPath = (await (await saveDocumentAs(page)).path())!;

  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "New" }).click();
  await page.getByRole("dialog", { name: "New Document" }).getByRole("button", { name: /^Assembly/ }).click();
  await page.getByRole("tab", { name: "Feature Manager" }).click();
  const tree = page.getByTestId("assembly-tree");
  await expect(tree).toContainText(/No components yet/);

  await insertComponent(page, partPath);
  const first = tree.getByRole("treeitem").nth(0);
  await expect(first).toContainText("Grounded");
  await insertComponent(page, partPath);
  const second = tree.getByRole("treeitem").nth(1);
  await expect(second).not.toContainText("Grounded");
  await expect(tree.getByRole("treeitem")).toHaveCount(2);
  await expect(tree).not.toContainText(/Loading|Error|File missing/);

  // Inserting selects the new component; its placement panel is live.
  const placement = page.getByTestId("component-placement");
  await placement.getByLabel("X position").fill("50");
  await placement.getByLabel("X position").press("Enter");
  await expect(placement.getByLabel("X position")).toHaveValue("50");

  // The grounded component's fields are locked.
  await first.click();
  await expect(placement.getByLabel("X position")).toBeDisabled();

  const saved = JSON.parse(readFileSync((await (await saveDocumentAs(page)).path())!, "utf8")) as {
    formatVersion: number;
    document: { kind: string; assembly: { components: { grounded: boolean; transform: { position: number[] } }[] } };
  };
  expect(saved.formatVersion).toBe(4);
  expect(saved.document.kind).toBe("assembly");
  expect(saved.document.assembly.components.map((c) => c.grounded)).toEqual([true, false]);
  expect(saved.document.assembly.components[1]!.transform.position).toEqual([50, 0, 0]);
});

test("a reopened assembly flags components it can't re-read, and Relink restores them", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  const partPath = (await (await saveDocumentAs(page)).path())!;

  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "New" }).click();
  await page.getByRole("dialog", { name: "New Document" }).getByRole("button", { name: /^Assembly/ }).click();
  await insertComponent(page, partPath);
  const assemblyPath = (await (await saveDocumentAs(page)).path())!;

  const openChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Open…" }).click();
  await (await openChooser).setFiles(assemblyPath);

  await page.getByRole("tab", { name: "Feature Manager" }).click();
  const tree = page.getByTestId("assembly-tree");
  const row = tree.getByRole("treeitem").first();
  await expect(row).toContainText("File missing");

  await row.click();
  const relinkChooser = page.waitForEvent("filechooser");
  await tree.getByRole("button", { name: /Relink/ }).click();
  await (await relinkChooser).setFiles(partPath);
  await expect(row).not.toContainText("File missing");
});

test("mates hold two components together, through editing, dragging and saving", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  const partPath = (await (await saveDocumentAs(page)).path())!;
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "New" }).click();
  await page.getByRole("dialog", { name: "New Document" }).getByRole("button", { name: /^Assembly/ }).click();
  await page.getByRole("tab", { name: "Feature Manager" }).click();
  const tree = page.getByTestId("assembly-tree");
  const rows = tree.getByRole("treeitem");
  await insertComponent(page, partPath);
  await expect(rows).toHaveCount(1);
  await insertComponent(page, partPath);
  await expect(rows.nth(1)).toContainText("6 DOF");
  const placement = page.getByTestId("component-placement");
  const x = placement.getByLabel("X position");
  expect(Number(await x.inputValue())).toBeGreaterThan(0); // beside the first, not on it

  // Still looking straight at the Front plane: the parts sit side by side, 200 px wide.
  const canvas = page.locator("canvas").first();
  const mates = page.getByTestId("mate-list");
  await ribbonButton(page, "Coincident").click();
  await expect(mates).toContainText("Click a face or edge of the component to move");
  await canvas.click({ position: { x: 751, y: 425 } }); // left edge of the second
  await expect(mates).toContainText("Click a face or edge of another component");
  await canvas.click({ position: { x: 701, y: 425 } }); // right edge of the first
  await expect(mates.getByRole("option")).toHaveText(["Coincident1"]);
  await expect(rows.nth(1)).toContainText("2 DOF");

  // Front faces: level, and the shared edge keeps them so. A gap is refused, not half done.
  await ribbonButton(page, "Distance").click();
  await canvas.click({ position: { x: 800, y: 425 } });
  await canvas.click({ position: { x: 600, y: 425 } });
  const distance = mates.getByLabel("Mate distance");
  await expect(distance).toHaveValue("0");
  await distance.fill("15");
  await distance.press("Enter");
  await expect(page.getByText(/can't hold together with the other mates/)).toBeVisible();
  await expect(distance).toHaveValue("0");

  // Without the edge the same value goes through, and the component moves.
  await mates.getByRole("option", { name: "Coincident1" }).click();
  await mates.getByRole("button", { name: "Delete Mate" }).click();
  await mates.getByRole("option", { name: "Distance1" }).click();
  await distance.fill("15");
  await distance.press("Enter");
  await expect(distance).toHaveValue("15");
  await rows.nth(1).click();
  await expect(rows.nth(1)).toContainText("3 DOF");
  expect(Math.abs(Number(await placement.getByLabel("Z position").inputValue()))).toBe(15);

  // It slides sideways but can't be moved off its distance.
  await x.fill("80");
  await x.press("Enter");
  await expect(x).toHaveValue("80");
  const z = placement.getByLabel("Z position");
  const held = await z.inputValue();
  await z.fill("40");
  await z.press("Enter");
  await expect(z).toHaveValue(held);

  // Escape while picking leaves everything as it is.
  await ribbonButton(page, "Parallel").click();
  await page.keyboard.press("Escape");
  await expect(mates).not.toContainText("Click a face");
  await expect(mates.getByRole("option")).toHaveCount(1);

  const saved = JSON.parse(readFileSync((await (await saveDocumentAs(page)).path())!, "utf8")) as {
    document: { assembly: { mates: { kind: string; value?: number }[] } };
  };
  expect(saved.document.assembly.mates.map((mate) => [mate.kind, mate.value])).toEqual([["distance", 15]]);

  await mates.getByRole("option", { name: "Distance1" }).click();
  await page.keyboard.press("Delete");
  await expect(mates.getByRole("option")).toHaveCount(0);
  await expect(rows).toHaveCount(2);
});

test("an assembly is checked for overlaps, exported and drawn with its parts list", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  const partPath = (await (await saveDocumentAs(page)).path())!;
  const newDocument = async (kind: RegExp) => {
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByRole("menuitem", { name: "New" }).click();
    await page.getByRole("dialog", { name: "New Document" }).getByRole("button", { name: kind }).click();
  };
  await newDocument(/^Assembly/);
  await page.getByRole("tab", { name: "Feature Manager" }).click();
  const rows = page.getByTestId("assembly-tree").getByRole("treeitem");
  await insertComponent(page, partPath);
  await expect(rows).toHaveCount(1);
  await insertComponent(page, partPath);
  await expect(rows).toHaveCount(2);

  // Side by side nothing overlaps; pushed 10 mm to the side of the first, the second does.
  await ribbonButton(page, "Interference").click();
  const check = page.getByTestId("interference");
  await expect(check).toContainText("No components overlap.");
  const x = page.getByTestId("component-placement").getByLabel("X position");
  await x.fill("10");
  await x.press("Enter");
  await expect(check).toContainText("The assembly has changed since this check.");
  await check.getByRole("button", { name: "Check Again" }).click();
  await expect(check).toContainText("Overlapping pairs: 1");
  await expect(check.getByRole("option")).toContainText(/<1> – .*<2>.*mm³/);
  await check.getByRole("button", { name: "Close Check" }).click();
  await expect(check).toHaveCount(0);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export STEP…" }).click();
  const step = readFileSync((await (await download).path())!, "utf8");
  expect(step.match(/= NEXT_ASSEMBLY_USAGE_OCCURRENCE\(/g)).toHaveLength(2);
  expect(step.match(/= MANIFOLD_SOLID_BREP\(/g)).toHaveLength(1);

  const assemblyPath = (await (await saveDocumentAs(page)).path())!;
  await newDocument(/^Drawing/);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Insert Model View" }).click();
  await (await chooser).setFiles(assemblyPath);
  await page.getByRole("dialog").getByRole("button", { name: /^Front/ }).click();
  await expect(page.getByText(/^Showing/)).toBeVisible();

  const again = page.waitForEvent("filechooser");
  await page.getByTestId("ribbon").getByRole("tab", { name: "Drawing" }).click();
  await ribbonButton(page, "Bill of Materials").click();
  await (await again).setFiles(assemblyPath);
  await expect(page.getByText("BILL OF MATERIALS", { exact: true })).toBeVisible();

  // Two copies of one part get one number between them; more are added by hand.
  const view = page.locator("svg[data-view-id]");
  const box = (await view.boundingBox())!;
  const balloons = page.getByTestId("balloon");
  await ribbonButton(page, "Auto Balloon").click();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(balloons).toHaveText(["1"]);
  await ribbonButton(page, "Balloon").click();
  await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.click(box.x + box.width * 0.8, box.y + box.height * 0.7);
  await expect(balloons).toHaveText(["1", "1", "1"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Delete");
  await expect(balloons).toHaveCount(2);
  await balloons.first().getByText("1").locator("..").hover();
  await page.mouse.down();
  await page.mouse.move(box.x - 100, box.y - 60, { steps: 4 });
  await page.mouse.up();
  const saved = JSON.parse(readFileSync((await (await saveDocumentAs(page)).path())!, "utf8")) as {
    document: { drawing: { tables: { rows: string[][] }[]; balloons: { labelY: number; anchorY: number }[] } };
  };
  expect(saved.document.drawing.balloons).toHaveLength(2);
  expect(saved.document.drawing.balloons[0]!.labelY).toBeLessThan(saved.document.drawing.balloons[0]!.anchorY - 10);
  expect(saved.document.drawing.tables[0]!.rows.slice(1).map((row) => [row[0], row[3]])).toEqual([["1", "2"]]);
});
