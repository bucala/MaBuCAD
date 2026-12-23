import { importSTEP, measureVolume, type Shape3D } from "replicad";
import { beforeAll, describe, expect, it } from "vitest";

import type { PlacedPart } from "@/assembly/parts";
import { loadText, pinText, plateText, twoCubesText } from "@/assembly/testParts";
import type { ComponentTransform } from "@/types/document";

import { exportAssembly, overlapOf } from "./assemblyShape";
import { initKernel } from "./occ";
import type { MeshData } from "./rebuild";

const PLATE = 40 * 40 - Math.PI * 25;
const still: ComponentTransform["quaternion"] = [0, 0, 0, 1];
/** A quarter turn about X: what pointed along Z now points along −Y. */
const tipped: ComponentTransform["quaternion"] = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];

function part(mesh: MeshData, partName: string, position: [number, number, number], quaternion = still, n = 1): PlacedPart {
  const name = `${partName}<${n}>`;
  return { componentId: name, name, partName, mesh, transform: { position, quaternion } };
}

let thin: MeshData;
let thick: MeshData;
let cubes: MeshData;

beforeAll(async () => {
  await initKernel();
  [thin, thick, cubes] = [await loadText(plateText(10)), await loadText(plateText(25)), await loadText(twoCubesText())];
}, 30_000);

describe("exportAssembly", () => {
  const records = (step: string, type: string) =>
    [...step.matchAll(new RegExp(`#(\\d+) = ${type}\\(([^;]*)\\);`, "g"))].map((m) => ({ id: m[1]!, body: m[2]! }));

  it("writes each part once and every component as a named use of it", async () => {
    const parts = [
      part(thin, "Doska", [0, 0, 0]),
      part(thick, "Kocka č. 2", [100, 0, 0], tipped),
      part(thin, "Doska", [0, 0, 50], still, 2),
    ];
    const step = await (await exportAssembly("step", "Zostava", parts)).text();

    expect(step).toContain("FILE_NAME('Zostava'");
    const thickName = "Kocka \\X2\\010D\\X0\\. 2";
    expect(records(step, "PRODUCT").map(({ body }) => body.split("'")[1])).toEqual(["Zostava", "Doska", thickName]);
    expect(records(step, "MANIFOLD_SOLID_BREP").map(({ body }) => body.split("'")[1])).toEqual(["Doska", thickName]);
    expect(step).not.toContain("STEP translator");

    const uses = records(step, "NEXT_ASSEMBLY_USAGE_OCCURRENCE").map(({ body }) => ({
      name: body.split("'")[3],
      child: body.match(/#\d+/g)![1],
    }));
    expect(uses.map(({ name }) => name)).toEqual(["Doska<1>", `${thickName}<1>`, "Doska<2>"]);
    expect(uses[0]!.child).toBe(uses[2]!.child);
    expect(uses[1]!.child).not.toBe(uses[0]!.child);

    const back = (await importSTEP(new Blob([step]))) as Shape3D;
    expect(measureVolume(back)).toBeCloseTo(PLATE * 45, 1);
    const [min, max] = back.boundingBox.bounds;
    // The tipped one spans x 100…140, y −25…0, z 0…40.
    [0, -25, 0].forEach((value, i) => expect(min[i]).toBeCloseTo(value, 3));
    [140, 40, 60].forEach((value, i) => expect(max[i]).toBeCloseTo(value, 3));
  });

  it("names the bodies of a part that has several, and tells apart parts of one name", async () => {
    const parts = [part(cubes, "Part", [0, 0, 0]), part(thin, "Part", [0, 0, 50], still, 2)];
    const step = await (await exportAssembly("step", "A", parts)).text();
    const names = records(step, "PRODUCT").map(({ body }) => body.split("'")[1]);
    expect(new Set(names)).toEqual(new Set(["A", "Part", "Part - 1", "Part - 2", "Part (2)"]));
    expect(measureVolume((await importSTEP(new Blob([step]))) as Shape3D)).toBeCloseTo(2000 + PLATE * 10, 1);
  });

  it("exports a single component, repeatedly, and STL", async () => {
    const one = [part(thin, "Plate", [5, 0, 0])];
    for (let i = 0; i < 3; i += 1) expect((await exportAssembly("step", "A", one)).size).toBeGreaterThan(1000);
    expect((await exportAssembly("stl-binary", "A", one)).size).toBeGreaterThan(500);
    await expect(exportAssembly("step", "A", [])).rejects.toThrow(/no geometry/);
  });
});

describe("overlapOf", () => {
  const plate = () => part(thin, "Plate", [0, 0, 0]);

  it("measures the shared volume, placed where it is", () => {
    const overlap = overlapOf(plate(), part(thin, "Plate", [0, 0, 4], still, 2))!;
    expect(overlap.volume).toBeCloseTo(PLATE * 6, 2);
    const z = overlap.positions.filter((_, i) => i % 3 === 2);
    expect(Math.min(...z)).toBeCloseTo(4, 4);
    expect(Math.max(...z)).toBeCloseTo(10, 4);
    expect(overlap.indices.length).toBeGreaterThan(0);
  });

  it("does not count parts that touch or are apart", () => {
    expect(overlapOf(plate(), part(thin, "Plate", [0, 0, 10], still, 2))).toBeNull();
    expect(overlapOf(plate(), part(thin, "Plate", [40, 0, 0], still, 2))).toBeNull();
    expect(overlapOf(plate(), part(thin, "Plate", [0, 0, 30], still, 2))).toBeNull();
  });

  it("tells a pin that fits its bore from one that doesn't", async () => {
    const exact = part(await loadText(pinText(5, 10)), "Pin", [0, 0, 0]);
    const press = part(await loadText(pinText(5.01, 10)), "Pin", [0, 0, 0]);
    expect(overlapOf(plate(), exact)).toBeNull();
    expect(overlapOf(plate(), press)!.volume).toBeCloseTo(Math.PI * (5.01 ** 2 - 25) * 10, 3);
  });

  it("finds a part hidden entirely inside another", async () => {
    const block = part(await loadText(plateText(25, { bored: false })), "Block", [0, 0, 0]);
    const inside = part(await loadText(pinText(3, 5)), "Pin", [0, 0, 10]);
    expect(overlapOf(block, inside)!.volume).toBeCloseTo(Math.PI * 45, 2);
  });
});
