import { expect, test } from "@playwright/test";

import { ribbonButton } from "./locators";
import { createRectangleSketch, extrudeCurrentSketch } from "./partWorkflows";

test("Up To Surface asks for a face, then ends the feature on the picked one", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);

  // A second profile inside the first, on the same plane.
  await page.getByRole("tab", { name: "Feature Manager" }).click();
  await page.getByRole("treeitem", { name: /^Front Plane/ }).click();
  await page.getByRole("tab", { name: "Sketch" }).click();
  await ribbonButton(page, "Sketch").click();
  await ribbonButton(page, "Rectangle").click();
  const canvas = page.locator("canvas").first();
  await canvas.click({ position: { x: 520, y: 370 } });
  await canvas.click({ position: { x: 560, y: 400 } });
  await ribbonButton(page, "Exit Sketch").click();
  await page.getByRole("tab", { name: "Features" }).click();
  await ribbonButton(page, "Extruded Cut").click();

  await page.getByRole("button", { name: "Up To Surface" }).click();
  await expect(page.getByTestId("geometry-status")).toHaveText("1 feature has an error", { timeout: 60_000 });
  await page.getByRole("button", { name: "Select End Face" }).click();
  await canvas.click({ position: { x: 650, y: 460 } });
  await expect(page.getByText("1 face(s) selected.")).toBeVisible();
  // One face is all there is to pick, so picking ends by itself.
  await expect(page.getByRole("button", { name: "Select End Face" })).toBeVisible();
  await expect(page.getByTestId("geometry-status")).toHaveText(/Model up to date/i, { timeout: 60_000 });
});

test("a circular pattern exposes the centre its axis passes through", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  await ribbonButton(page, "Circular Pattern").click();

  await expect(page.getByLabel("Centre X (mm)")).toHaveValue("0");
  await expect(page.getByLabel("Centre Z (mm)")).toHaveCount(0); // along the axis itself
  await page.getByLabel("Centre X (mm)").fill("25");
  await expect(page.getByLabel("Centre X (mm)")).toHaveValue("25");
  await expect(page.getByTestId("geometry-status")).toHaveText(/Model up to date/i, { timeout: 60_000 });
});

test("a picked edge stays filleted when the part is resized", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  const canvas = page.locator("canvas").first();

  await ribbonButton(page, "Fillet").click();
  await expect(page.getByText(/^No edges picked yet/)).toBeVisible();
  // The camera still looks straight at the sketch, so its top line is an edge of the body.
  await canvas.click({ position: { x: 600, y: 350 } });
  await expect(page.getByText(/^1 edge\(s\) selected/)).toBeVisible();
  // Elsewhere along the same edge takes it out again.
  await canvas.click({ position: { x: 560, y: 350 } });
  await expect(page.getByText(/^No edges selected/)).toBeVisible();
  await canvas.click({ position: { x: 600, y: 350 } });
  await expect(page.getByText(/^1 edge\(s\) selected/)).toBeVisible();
  await page.getByRole("button", { name: "Done Selecting" }).click();

  await page.getByRole("tab", { name: "Feature Manager" }).click();
  await page.getByRole("treeitem", { name: /Boss-Extrude1/ }).dblclick();
  await page.getByRole("tab", { name: "Property Manager" }).click();
  await page.getByLabel(/^Depth/).fill("75");
  await expect(page.getByTestId("geometry-status")).toHaveText(/Model up to date/i, { timeout: 60_000 });
});

test("Shell opens the face that was picked", async ({ page }) => {
  await page.goto("/");
  await createRectangleSketch(page);
  await extrudeCurrentSketch(page);
  await ribbonButton(page, "Shell").click();
  await expect(page.getByText(/^No faces selected/)).toBeVisible();

  await page.getByRole("button", { name: "Select Faces" }).click();
  await page.locator("canvas").first().click({ position: { x: 600, y: 425 } });
  await expect(page.getByText(/^1 face\(s\) selected/)).toBeVisible();
  await page.getByRole("button", { name: "Done Selecting" }).click();
  await expect(page.getByTestId("geometry-status")).toHaveText(/Model up to date/i, { timeout: 60_000 });
});
