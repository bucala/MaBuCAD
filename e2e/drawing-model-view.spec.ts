import { readFileSync, writeFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import type { SavedDocument } from "../src/io/documentValidation";
import type { DrawingSheetData } from "../src/types/document";

import { ribbonButton } from "./locators";
import {
  createRectangleSketch,
  extrudeCurrentSketch,
  saveDocumentAs,
} from "./partWorkflows";

/**
 * Drawing ▸ Insert Model View end to end — under the exact CSP the packaged Tauri app
 * ships, not the dev server's default of none.
 *
 * Why the CSP matters here and nowhere else in the suite: the OCCT wasm glue generates
 * embind invoker functions at runtime through `new Function`, so a policy without
 * `'unsafe-eval'` lets the kernel *compile* fine and then die the moment a projection (or
 * a Circular Pattern) first exercises a generated invoker — exactly the crash that shipped
 * in the released app and got saved into the supplied Part2.mabucad's Circular Pattern
 * feature. A plain dev-server test would never catch a regression here because the dev
 * server serves no CSP at all, so this file reads the shipped policy straight from
 * `src-tauri/tauri.conf.json` and injects it into the page as a `<meta>` CSP — the same
 * delivery mechanism Tauri itself uses — meaning the test can never drift from what the
 * packaged app actually enforces.
 */
const tauriConfig = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
) as { app: { security: { csp: string } } };
const SHIPPED_CSP = tauriConfig.app.security.csp;

/** Injects `csp` into the production-preview index document as a `<meta>` CSP — the way
 * Tauri delivers the policy — so the browser enforces it for everything the page then
 * loads. Must be armed before the navigation it should apply to. */
async function enforceCsp(page: Page, baseURL: string | undefined, csp: string) {
  if (!baseURL) throw new Error("Playwright CSP baseURL is not configured");
  const indexUrl = new URL("/", baseURL).toString();
  await page.route(indexUrl, async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace(
      "<head>",
      `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`,
    );
    await route.fulfill({ response, body: html });
  });
}

/** Draws a rectangle, extrudes it (booting the wasm kernel) and saves the Part; returns
 * the saved file's path — the same shape `documents.spec.ts`'s round trip ends with. */
async function buildAndSavePart(page: Page): Promise<string> {
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  const path = await (await saveDocumentAs(page)).path();
  if (!path) throw new Error("Playwright did not persist the downloaded Part file");
  return path;
}

/** Creates a fresh Drawing and picks `partPath` for Insert Model View — the browser's
 * file-input fallback is what Playwright's `filechooser` event lands on (`io/files.ts`).
 * Stops right after the pick: a failed projection (the CSP control test) never opens the
 * orientation dialog this leaves to its own caller. */
async function pickModelViewPart(page: Page, partPath: string) {
  await page.getByRole("button", { name: "File" }).click();
  await page.getByRole("menuitem", { name: "New" }).click();
  await page
    .getByRole("dialog", { name: "New Document" })
    .getByRole("button", { name: /^Drawing/ })
    .click();

  const fileChooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Insert Model View" }).click();
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(partPath);
}

/** `pickModelViewPart` plus picking "Front" from the orientation dialog that opens once the
 * part is projected — matching every test below's assumption of a `front`-projection view
 * at the start. */
async function insertModelViews(page: Page, partPath: string) {
  await pickModelViewPart(page, partPath);
  await page
    .getByRole("dialog", { name: "Choose Model View Orientation" })
    .getByRole("button", { name: "Front", exact: true })
    .click();
}

async function savedSheet(page: Page): Promise<DrawingSheetData> {
  const path = await (await saveDocumentAs(page)).path();
  if (!path) throw new Error("Playwright did not persist the downloaded Drawing file");
  const saved = JSON.parse(readFileSync(path, "utf8")) as SavedDocument;
  if (!saved.document.drawing) throw new Error("The saved document has no drawing sheet");
  return saved.document.drawing;
}

/** Pick real rendered rectangle corners, independently of the application's picking math.
 * The source part is the actual prism built by buildAndSavePart, never a fixture cache. */
async function renderedCorner(page: Page, viewId: string, right = false) {
  // Not Playwright's `boundingBox`, which counts the width of the lines in.
  const rect = await page.locator(`svg[data-view-id="${viewId}"]`).evaluate((element) => {
    const { x, y, width } = element.getBoundingClientRect();
    return { x, y, width };
  });
  return { x: rect.x + (right ? rect.width : 0), y: rect.y };
}

/** Arms `drawing.projected`, clicks `sourceViewId` to open its directional-arrow overlay,
 * then clicks the arrow for `target` (each arrow is titled "Project <DIRECTION>" regardless
 * of which screen side it floats on) — pairing the click with the re-pick file chooser
 * `runCreateProjectedView` always triggers in the browser build (no persisted path). */
async function addProjectedView(page: Page, sourceViewId: string, target: string, partPath: string) {
  await ribbonButton(page, "Projected").click();
  const sourceRect = await page.locator(`svg[data-view-id="${sourceViewId}"]`).boundingBox();
  if (!sourceRect) throw new Error("The projected view's source is not rendered");
  await page.mouse.click(sourceRect.x + sourceRect.width / 2, sourceRect.y + sourceRect.height / 2);

  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator(`button[title="Project ${target.toUpperCase()}"]`).click();
  await (await chooserPromise).setFiles(partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(
    new RegExp(`${target.toUpperCase()} view projected`, "i"),
    { timeout: 60_000 },
  );
}

async function dragView(page: Page, viewId: string, dx: number, dy: number) {
  const handle = page.locator(`[data-view-handle="${viewId}"]`);
  const rect = await handle.boundingBox();
  if (!rect) throw new Error("The drawing view has no drag handle");
  const pixelsPerMm = await page.getByTestId("drawing-sheet").evaluate((sheet) =>
    sheet.getBoundingClientRect().width / (sheet as unknown as SVGSVGElement).viewBox.baseVal.width,
  );
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    rect.x + rect.width / 2 + dx * pixelsPerMm,
    rect.y + rect.height / 2 + dy * pixelsPerMm,
    { steps: 6 },
  );
  await page.mouse.up();
}

test("Insert Model View projects the chosen orientation under the shipped Tauri CSP", async ({ page, baseURL }) => {
  test.setTimeout(120_000);

  // The whole flow — extrude and projection both — runs under the exact shipped policy,
  // since the packaged app enforces it for the whole session, not just one command.
  await enforceCsp(page, baseURL, SHIPPED_CSP);
  await page.goto("/");

  const partPath = await buildAndSavePart(page);
  await insertModelViews(page, partPath);

  // Success lands as the "Inserted view of…" toast in the status bar readout.
  await expect(page.getByTestId("geometry-status")).toContainText(/Inserted view of/i, {
    timeout: 60_000,
  });
  // And the sheet really took the views: the toolbar's Update Views button only renders
  // once a `sourcePart` exists, so this doubles as the structural proof the views (and not
  // just a toast) landed.
  await expect(page.getByRole("button", { name: "Update Views" })).toBeVisible();

  // The Phase 3 derived-view commands must be real Drawing commands, not ribbon placeholders.
  await page.getByTestId("ribbon").getByRole("tab", { name: "Drawing" }).click();
  await expect(page.getByRole("button", { name: "Auxiliary" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Broken" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Crop" })).toBeVisible();

  // Updating against the *same, unchanged* part file must recognise that re-projecting
  // could only reproduce the cache it already has, and skip the part rebuild entirely
  // (`DrawingSheetData.sourceContentHash`). Proven from the outside by the command's own
  // report: the "unchanged" wording is only reachable through the skip branch, never
  // through a real re-projection, which reports "Views updated" instead.
  const updateChooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Update Views" }).last().click();
  await (await updateChooserPromise).setFiles(partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/unchanged — views are already up to date/i, {
    timeout: 60_000,
  });
});

test("the same flow under the previous CSP (no 'unsafe-eval') fails the way the shipped app did", async ({ page, baseURL }) => {
  test.setTimeout(120_000);

  // Build the Part without any injected policy first — the extrude path is precisely what
  // already worked under the old policy (the supplied Part2.mabucad carries built
  // extrudes), so the part file is safe to build here. Then reload into a page enforcing
  // the shipped policy minus 'unsafe-eval' for the drawing step alone.
  await page.goto("/");
  const partPath = await buildAndSavePart(page);

  await enforceCsp(page, baseURL, SHIPPED_CSP.replace(" 'unsafe-eval'", ""));
  await page.goto("/");
  await pickModelViewPart(page, partPath);

  // The projection dies inside the kernel's embind glue and surfaces as the command's own
  // failure toast — the exact symptom the CSP fix exists to keep from coming back. This
  // control also proves the harness above genuinely enforces the policy: without a
  // failure here, the positive test would be proving nothing.
  await expect(page.getByTestId("geometry-status")).toContainText(/Insert Model View failed/i, {
    timeout: 60_000,
  });
});

test("zoomed and panned drawing picks create real dimensions and view alignment remains linked", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  await enforceCsp(page, baseURL, SHIPPED_CSP);
  await page.goto("/");
  const partPath = await buildAndSavePart(page);
  await insertModelViews(page, partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/Inserted view of/i, { timeout: 60_000 });
  const initial = await savedSheet(page);
  const front = initial.views.find((view) => view.projection === "front")!;
  await page.getByTestId("ribbon").getByRole("tab", { name: "Drawing" }).click();
  await addProjectedView(page, front.id, "right", partPath);
  const right = (await savedSheet(page)).views.find((view) => view.projection === "right")!;
  // Upright beside the front view, as high and level with it.
  expect(right.height).toBeCloseTo(front.height, 4);
  expect(right.y).toBe(front.y);

  await page.getByRole("button", { name: "Zoom out", exact: true }).click();
  await page.getByRole("button", { name: "Zoom out", exact: true }).click();
  const paper = await page.getByTestId("drawing-sheet").boundingBox();
  if (!paper) throw new Error("The drawing sheet is not rendered");
  await page.mouse.move(paper.x + 30, paper.y + 30);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(paper.x + 115, paper.y + 70, { steps: 6 });
  await page.mouse.up({ button: "middle" });

  await ribbonButton(page, "Smart Dimension").click();
  const first = await renderedCorner(page, front.id);
  const second = await renderedCorner(page, front.id, true);
  await page.mouse.click(first.x, first.y);
  const marker = page.getByTestId("dimension-first-pick");
  await expect(marker).toBeVisible();
  expect(Number(await marker.getAttribute("cx"))).toBeCloseTo(front.x - front.width * front.scale / 2);
  expect(Number(await marker.getAttribute("cy"))).toBeCloseTo(front.y - front.height * front.scale / 2);
  await page.mouse.click(first.x, first.y);
  await expect(page.locator("[data-drawing-dimension]")).toHaveCount(0);
  const other = await renderedCorner(page, right.id);
  await page.mouse.click(other.x, other.y);
  await expect(page.locator("[data-drawing-dimension]")).toHaveCount(0);
  await expect(marker).toBeVisible();
  await page.mouse.click(second.x, second.y);
  await expect(page.locator("[data-drawing-dimension]")).toHaveCount(1);
  await expect(marker).toHaveCount(0);
  await expect(page.locator("[data-drawing-dimension] text")).toHaveText(front.width.toFixed(2));

  await ribbonButton(page, "Ordinate").click();
  await page.mouse.click(first.x, first.y);
  await expect(page.getByTestId("ordinate-datum-pick")).toBeVisible();
  await page.mouse.click(other.x, other.y);
  expect((await savedSheet(page)).ordinateChains ?? []).toHaveLength(0);
  await page.mouse.click(second.x, second.y);
  const measured = await savedSheet(page);
  expect(measured.dimensions![0]).toMatchObject({ parentViewId: front.id, kind: "horizontal" });
  expect(measured.dimensions![0].value).toBeCloseTo(front.width);
  expect(measured.ordinateChains![0].parentViewId).toBe(front.id);
  expect(measured.ordinateChains![0].points[0].value).toBeCloseTo(front.width);
  await page.screenshot({ path: testInfo.outputPath("drawing-dimensions-zoom-pan.png") });

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("ordinate-datum-pick")).toHaveCount(0);
  await expect(page.locator(`[data-view-handle="${right.id}"]`)).toBeVisible();
  await dragView(page, right.id, 12, 10);
  let sheet = await savedSheet(page);
  expect(sheet.views.find((view) => view.id === right.id)).toMatchObject({ y: front.y });
  expect(sheet.views.find((view) => view.id === right.id)!.x).toBeCloseTo(right.x + 12);
  await page.getByRole("button", { name: "Unlink Position", exact: true }).click();
  await dragView(page, right.id, 0, 10);
  sheet = await savedSheet(page);
  expect(sheet.views.find((view) => view.id === right.id)!.y).toBeCloseTo(front.y + 10);
  expect(sheet.views.find((view) => view.id === right.id)!.alignmentUnlocked).toBe(true);
  await page.getByRole("button", { name: "Re-link Position", exact: true }).click();
  sheet = await savedSheet(page);
  expect(sheet.views.find((view) => view.id === right.id)).toMatchObject({ y: front.y, alignmentUnlocked: false });

  const dimension = sheet.dimensions![0];
  await dragView(page, front.id, 6, 8);
  const moved = await savedSheet(page);
  expect(moved.views.find((view) => view.id === right.id)!.y).toBeCloseTo(front.y + 8);
  expect(moved.dimensions![0].x1).toBeCloseTo(dimension.x1 + 6);
  expect(moved.dimensions![0].y1).toBeCloseTo(dimension.y1 + 8);
  expect(moved.ordinateChains![0].datumY).toBeCloseTo(sheet.ordinateChains![0].datumY + 8);
  await page.screenshot({ path: testInfo.outputPath("drawing-linked-views.png") });

  await page.getByTestId("ribbon").getByRole("tab", { name: "Home" }).click();
  await ribbonButton(page, "Undo").click();
  const undone = await savedSheet(page);
  expect(undone.views).toEqual(sheet.views);
  expect(undone.dimensions).toEqual(sheet.dimensions);
});

test("a new section finds its own place, and dimensions follow the changed part", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  await enforceCsp(page, baseURL, SHIPPED_CSP);
  await page.goto("/");
  const partPath = await buildAndSavePart(page);
  await insertModelViews(page, partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/Inserted view of/i, { timeout: 60_000 });
  const front = (await savedSheet(page)).views[0]!;
  await page.getByTestId("ribbon").getByRole("tab", { name: "Drawing" }).click();
  await addProjectedView(page, front.id, "left", partPath);

  // Between the two upright edges, each clicked at another height.
  const rect = await page.locator(`svg[data-view-id="${front.id}"]`).evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  });
  await ribbonButton(page, "Smart Dimension").click();
  await page.mouse.move(rect.x + 2, rect.y + rect.height * 0.3);
  await expect(page.getByTestId("pick-preview").locator("line")).toHaveCount(1);
  await page.mouse.click(rect.x + 2, rect.y + rect.height * 0.3);
  await page.mouse.click(rect.x + rect.width - 2, rect.y + rect.height * 0.7);
  await expect(page.locator("[data-drawing-dimension] text")).toHaveText(front.width.toFixed(2));
  await page.keyboard.press("Escape");

  await ribbonButton(page, "Section").click();
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  const sectionChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Create section view", exact: true }).click();
  await (await sectionChooser).setFiles(partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/Section view created/i, { timeout: 60_000 });
  const { views } = await savedSheet(page);
  const [section, left] = [views.find(({ kind }) => kind === "section")!, views.find(({ projection }) => projection === "left")!];
  const apart = (a: typeof left, b: typeof left) =>
    Math.abs(a.x - b.x) > ((a.width + b.width) * a.scale) / 2 || Math.abs(a.y - b.y) > ((a.height + b.height) * a.scale) / 2;
  expect(apart(section, left) && apart(section, front)).toBe(true);

  // The part grows by 10 mm on its right.
  const part = JSON.parse(readFileSync(partPath, "utf8")) as SavedDocument;
  const [sketch] = Object.values(part.sketches);
  const edge = Math.max(...sketch!.points.map(({ x }) => x));
  for (const point of sketch!.points) if (Math.abs(point.x - edge) < 1e-6) point.x += 10;
  const changed = testInfo.outputPath("changed.mabucad");
  writeFileSync(changed, JSON.stringify(part));
  const updateChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Update Views" }).first().click();
  await (await updateChooser).setFiles(changed);
  await expect(page.getByTestId("geometry-status")).toContainText(/Views updated/i, { timeout: 60_000 });
  await expect(page.locator("[data-drawing-dimension] text")).toHaveText((front.width + 10).toFixed(2));
  await expect(page.locator("[data-lost]")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("drawing-followed.png") });
});

/** Turns the saved rectangle into a plate with a leaning right side, 60° at its lower left,
 * and a bore of the given radius. */
function boredPlate(partPath: string, to: string, radius: number) {
  const part = JSON.parse(readFileSync(partPath, "utf8")) as SavedDocument;
  const [sketch] = Object.values(part.sketches);
  const lowest = Math.min(...sketch!.points.map(({ y }) => y));
  const left = Math.min(...sketch!.points.map(({ x }) => x));
  for (const point of sketch!.points) {
    const [right, upper] = [point.x - left > 1e-6, point.y - lowest > 1e-6];
    point.x = (right ? 80 : 0) + (upper ? 40 / Math.sqrt(3) : 0);
    point.y = upper ? 40 : 0;
  }
  sketch!.constraints = [];
  sketch!.dimensions = [];
  const common = { suppressed: false, isDefault: false };
  part.sketches.bore = {
    ...sketch!,
    id: "bore",
    points: [{ ...sketch!.points[0]!, id: "bore-p", x: 55, y: 20 }],
    entities: [{ id: "bore-c", kind: "circle", center: "bore-p", radius, construction: false }],
  } as (typeof part.sketches)[string];
  part.document.features.push(
    { ...common, id: "bore", name: "Bore sketch", kind: "sketch", parents: [], parameters: {} },
    { ...common, id: "bored", name: "Bore", kind: "cut-extrude", parents: ["bore"], parameters: { depth: 10, endCondition: "through-all", operation: "cut" } },
  );
  part.document.rollbackIndex = part.document.features.length;
  writeFileSync(to, JSON.stringify(part));
}

test("angles and diameters are drawn, dragged and follow the part", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  await enforceCsp(page, baseURL, SHIPPED_CSP);
  await page.goto("/");
  const saved = await buildAndSavePart(page);
  const [first, second] = [testInfo.outputPath("first.mabucad"), testInfo.outputPath("second.mabucad")];
  boredPlate(saved, first, 8);
  boredPlate(saved, second, 11);
  await insertModelViews(page, first);
  await expect(page.getByTestId("geometry-status")).toContainText(/Inserted view of/i, { timeout: 60_000 });
  const front = (await savedSheet(page)).views[0]!;
  await page.getByTestId("ribbon").getByRole("tab", { name: "Drawing" }).click();

  /** A point of the part on the screen. */
  const at = async (x: number, y: number) => {
    const rect = await page.locator(`svg[data-view-id="${front.id}"]`).evaluate((element) => {
      const { x: left, bottom, width } = element.getBoundingClientRect();
      return { left, bottom, width };
    });
    const scale = rect.width / front.width;
    return [rect.left + x * scale, rect.bottom - y * scale] as const;
  };
  const value = (kind: string) => page.locator(`[data-kind="${kind}"] text`);

  await ribbonButton(page, "Smart Dimension").click();
  await page.mouse.click(...(await at(35, 0)));
  await page.mouse.click(...(await at(30 / Math.sqrt(3), 30)));
  await expect(value("angle")).toHaveText("60°");
  // The rim of the bore, then empty paper above the plate.
  await page.mouse.click(...(await at(63, 20)));
  await page.mouse.click(...(await at(75, 58)));
  await expect(value("diameter")).toHaveText("⌀16.00");
  await page.keyboard.press("Escape");
  await page.screenshot({ path: testInfo.outputPath("sizes.png") });

  // Dragged to the other side of the leaning edge, it is the angle there.
  const [fromX, fromY] = await value("angle").evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x + width / 2, y + height / 2] as const;
  });
  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move(...(await at(-8, 16)), { steps: 5 });
  await page.mouse.up();
  await expect(value("angle")).toHaveText("120°");

  const updateChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Update Views" }).first().click();
  await (await updateChooser).setFiles(second);
  await expect(page.getByTestId("geometry-status")).toContainText(/Views updated/i, { timeout: 60_000 });
  await expect(value("diameter")).toHaveText("⌀22.00");
  await expect(value("angle")).toHaveText("120°");
  await expect(page.locator("[data-lost]")).toHaveCount(0);

  const [x, y] = await value("diameter").evaluate((element) => {
    const { x: left, y: top, width, height } = element.getBoundingClientRect();
    return [left + width / 2, top + height / 2] as const;
  });
  await page.mouse.dblclick(x, y);
  await page.getByLabel("Shown as").selectOption("radius");
  await page.screenshot({ path: testInfo.outputPath("form.png") });
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(value("radius")).toHaveText("R11.00");
  await page.screenshot({ path: testInfo.outputPath("sizes-followed.png") });
});

test("horizontal sections and horizontal-axis auxiliary views start in their source column", async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  await enforceCsp(page, baseURL, SHIPPED_CSP);
  // The real one would wait for somebody to answer the print dialog.
  await page.addInitScript(() => {
    window.print = () => document.documentElement.setAttribute("data-print-called", "");
  });
  await page.goto("/");
  const partPath = await buildAndSavePart(page);
  await insertModelViews(page, partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/Inserted view of/i, { timeout: 60_000 });
  const initial = await savedSheet(page);
  const front = initial.views.find((view) => view.projection === "front")!;
  await page.getByTestId("ribbon").getByRole("tab", { name: "Drawing" }).click();
  const pickSource = async () => {
    const rect = await page.locator(`svg[data-view-id="${front.id}"]`).boundingBox();
    if (!rect) throw new Error("The source view is not rendered");
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  };

  await ribbonButton(page, "Section").click();
  await pickSource();
  await page.getByRole("button", { name: "Horizontal cut", exact: true }).click();
  const sectionChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Create section view", exact: true }).click();
  await (await sectionChooser).setFiles(partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/Section view created/i, { timeout: 60_000 });
  let sheet = await savedSheet(page);
  const section = sheet.views.find((view) => view.kind === "section")!;
  expect(section.x).toBe(front.x);
  expect(section.y).toBeGreaterThan(front.y);

  await ribbonButton(page, "Auxiliary").click();
  await pickSource();
  await page.getByRole("button", { name: "Tilt around horizontal screen axis", exact: true }).click();
  const auxiliaryChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Create auxiliary view", exact: true }).click();
  await (await auxiliaryChooser).setFiles(partPath);
  await expect(page.getByTestId("geometry-status")).toContainText(/Auxiliary view created/i, { timeout: 60_000 });
  sheet = await savedSheet(page);
  const auxiliary = sheet.views.find((view) => view.kind === "auxiliary")!;
  expect(auxiliary.x).toBe(front.x);
  expect(auxiliary.y).toBeGreaterThan(front.y);
  await dragView(page, front.id, 5, 0);
  const moved = await savedSheet(page);
  for (const derived of [section, auxiliary]) {
    expect(moved.views.find((view) => view.id === derived.id)!.x).toBeCloseTo(front.x + 5);
  }

  // Printed at its true size, whatever the zoom on screen, without the selection around the
  // view just dragged.
  await page.getByRole("button", { name: "Print / PDF" }).click();
  await expect(page.locator("html[data-print-called]")).toHaveCount(1);
  await page.emulateMedia({ media: "print" });
  const paper = page.getByTestId("sheet-print");
  const onPaper = await paper.locator(`svg[data-view-id="${front.id}"]`).evaluate((element) => {
    const mm = (px: number) => (px * 25.4) / 96;
    const { x, y, width } = element.getBoundingClientRect();
    return { x: mm(x), y: mm(y), width: mm(width) };
  });
  expect(onPaper.width).toBeCloseTo(front.width * front.scale, 1);
  expect(onPaper.x).toBeCloseTo(front.x + 5 - (front.width * front.scale) / 2, 1);
  expect(onPaper.y).toBeCloseTo(front.y - (front.height * front.scale) / 2, 1);
  await expect(paper.locator('[class*="Selected"], [class*="Active"]')).toHaveCount(0);
  await expect(paper.locator('[fill="url(#print-section-hatch)"]').first()).toBeAttached();
  await expect(page.locator("#print-section-hatch")).toHaveCount(1);

  // One page exactly the size of an A3 sheet, in points; and nothing stays behind.
  const pdf = (await page.pdf({ preferCSSPageSize: true })).toString("latin1");
  expect(pdf.match(/\/Type \/Page\b/g)).toHaveLength(1);
  const [width, height] = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf)!.slice(1).map(Number);
  expect(Math.abs(width! - (420 / 25.4) * 72)).toBeLessThan(1);
  expect(Math.abs(height! - (297 / 25.4) * 72)).toBeLessThan(1);
  await expect(paper).toHaveCount(0);
});
