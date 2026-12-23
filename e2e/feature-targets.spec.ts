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
  const useFace = page.getByRole("button", { name: "Use Selected Face" });
  await expect(useFace).toBeDisabled();

  await page.getByRole("button", { name: /^Selection filter: / }).click();
  await canvas.click({ position: { x: 650, y: 460 } });
  await expect(page.getByText(/^Face \d+ selected$/)).toBeVisible();
  await useFace.click();
  await expect(page.getByText("Ends on the selected face.")).toBeVisible();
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
