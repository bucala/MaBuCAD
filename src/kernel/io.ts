import { importSTEP, importSTL } from "replicad";

import type { Sketch } from "@/sketch/types";
import type { CadDocument } from "@/types/document";
import { initKernel } from "./occ";
import { getCurrentShape, rebuildDocumentSync } from "./rebuild";

/**
 * Interchange formats.
 *
 * IGES is deliberately absent: the OpenCASCADE build this project ships contains no IGES
 * symbols at all, so supporting it means rebuilding the WebAssembly kernel with the IGES
 * modules enabled rather than writing more TypeScript. See the README.
 */
export type ExportFormat = "step" | "stl-binary" | "stl-ascii";

export const EXPORT_EXTENSIONS: Record<ExportFormat, string> = {
  step: "step",
  "stl-binary": "stl",
  "stl-ascii": "stl",
};

export class NoGeometryError extends Error {
  constructor() {
    super("There is no geometry to export yet");
    this.name = "NoGeometryError";
  }
}

/** One ISO 10303-21 string literal's contents (without the surrounding apostrophes).
 *
 * STEP's exchange-file alphabet is ASCII: apostrophes and reverse solidi are doubled,
 * while every other non-printable/non-ASCII code point is emitted through the standard
 * `\X2\` (BMP) or `\X4\` (full Unicode) directive. Keeping ordinary ASCII readable makes
 * a file header still useful in a text editor, while names such as `Príruba č. 2` remain
 * lossless when another CAD system reads them.
 */
function stepString(value: string): string {
  const name = value.trim() || "Untitled";
  let encoded = "";

  for (const character of name) {
    const codePoint = character.codePointAt(0)!;
    if (character === "'") {
      encoded += "''";
    } else if (character === "\\") {
      encoded += "\\\\";
    } else if (codePoint >= 0x20 && codePoint <= 0x7e) {
      encoded += character;
    } else if (codePoint <= 0xffff) {
      encoded += `\\X2\\${codePoint.toString(16).toUpperCase().padStart(4, "0")}\\X0\\`;
    } else {
      encoded += `\\X4\\${codePoint.toString(16).toUpperCase().padStart(8, "0")}\\X0\\`;
    }
  }

  return encoded;
}

const STEP_LITERAL = "'(?:''|[^'])*'";

/**
 * Replaces the plain `STEPControl_Writer`'s generic OpenCASCADE labels with the active
 * MaBuCAD document name.
 *
 * `Shape.blobSTEP()` intentionally remains the writer (see `exportModel` below): unlike
 * replicad's XCAF-based module helper it releases every OCCT object deterministically and
 * survives repeated exports. That safe API exposes no product-name option, so naming is a
 * narrow Part-21 metadata pass over its text result instead:
 *
 * - HEADER `FILE_NAME` — what file inspectors and PDM systems show;
 * - DATA `PRODUCT` id/name — what importing CAD systems use for the part/component name;
 * - representation and solid names — useful when a downstream system exposes the B-Rep
 *   representation rather than the product record.
 *
 * No entity ids, references, topology or numeric geometry are touched. Throwing when the
 * two required records disappear is deliberate: an upstream writer-format change must
 * fail visibly rather than silently regress to the generic translator name again.
 */
export function nameStepModel(step: string, modelName: string): string {
  const literal = `'${stepString(modelName)}'`;
  let foundFileName = false;
  let foundProduct = false;
  // One scan and one output string even for a multi-megabyte STEP file. The alternatives
  // keep PRODUCT's two string fields together while every other record changes only its
  // first field.
  const metadataPattern = new RegExp(
    [
      `(\\bFILE_NAME\\s*\\(\\s*)${STEP_LITERAL}`,
      `(\\bPRODUCT\\s*\\(\\s*)${STEP_LITERAL}(\\s*,\\s*)${STEP_LITERAL}`,
      `(\\b(?:ADVANCED_BREP_SHAPE_REPRESENTATION|MANIFOLD_SOLID_BREP)\\s*\\(\\s*)${STEP_LITERAL}`,
    ].join("|"),
    "g",
  );

  const named = step.replace(
    metadataPattern,
    (
      _match,
      fileNamePrefix: string | undefined,
      productPrefix: string | undefined,
      productSeparator: string | undefined,
      shapePrefix: string | undefined,
    ) => {
      if (fileNamePrefix) {
        foundFileName = true;
        return `${fileNamePrefix}${literal}`;
      }
      if (productPrefix) {
        foundProduct = true;
        return `${productPrefix}${literal}${productSeparator}${literal}`;
      }
      return `${shapePrefix}${literal}`;
    },
  );

  if (!foundFileName) {
    throw new Error("STEP writer output has no FILE_NAME metadata record");
  }
  if (!foundProduct) {
    throw new Error("STEP writer output has no PRODUCT metadata record");
  }

  return named;
}

/** One STEP record this app renames, with the references that tell which part it belongs to. */
const ASSEMBLY_RECORD = new RegExp(
  `#(\\d+)\\s*=\\s*(NEXT_ASSEMBLY_USAGE_OCCURRENCE|PRODUCT_DEFINITION_SHAPE|PRODUCT_DEFINITION_FORMATION|PRODUCT_DEFINITION|PRODUCT|SHAPE_DEFINITION_REPRESENTATION|ADVANCED_BREP_SHAPE_REPRESENTATION|SHAPE_REPRESENTATION|MANIFOLD_SOLID_BREP)\\s*\\(((?:${STEP_LITERAL}|[^';])*)\\)\\s*;`,
  "g",
);

/**
 * As `nameStepModel`, for an assembly: names the assembly itself, each part, and each
 * component's occurrence of its part. `components` are in the order they were written.
 *
 * The writer already emits a real assembly — a product per distinct part and one
 * `NEXT_ASSEMBLY_USAGE_OCCURRENCE` per component — so only names are filled in, found by
 * following the records' own references rather than by their order in the file.
 */
export function nameStepAssembly(
  step: string,
  assemblyName: string,
  components: readonly { component: string; part: string }[],
): string {
  const records = new Map<string, { type: string; refs: string[] }>();
  const uses: { id: string; parent: string; child: string }[] = [];
  for (const [, id, type, body] of step.matchAll(ASSEMBLY_RECORD)) {
    const refs = [...body!.replace(new RegExp(STEP_LITERAL, "g"), "").matchAll(/#(\d+)/g)].map((match) => match[1]!);
    records.set(id!, { type: type!, refs });
    if (type === "NEXT_ASSEMBLY_USAGE_OCCURRENCE") uses.push({ id: id!, parent: refs[0]!, child: refs[1]! });
  }

  const children = new Set(uses.map((use) => use.child));
  const root = uses.find((use) => !children.has(use.parent))?.parent;
  const top = uses.filter((use) => use.parent === root);
  if (!root || top.length !== components.length) throw new Error("STEP writer output has an unexpected assembly structure");

  // Product definition → name; several bodies in one part are a level of their own.
  const definitions = new Map([[root, assemblyName]]);
  const names = new Map<string, string>();
  top.forEach(({ id, child }, index) => {
    if ((definitions.get(child) ?? components[index]!.part) !== components[index]!.part) {
      throw new Error("STEP writer output has its components in an unexpected order");
    }
    names.set(id, components[index]!.component);
    definitions.set(child, components[index]!.part);
  });
  const bodies = new Map<string, number>();
  for (const { id, parent, child } of uses) {
    if (parent === root) continue;
    const body = (bodies.get(parent) ?? 0) + 1;
    bodies.set(parent, body);
    const name = `${definitions.get(parent) ?? assemblyName} - ${body}`;
    names.set(id, name);
    if (!definitions.has(child)) definitions.set(child, name);
  }

  for (const [id, name] of definitions) {
    const product = records.get(records.get(id)?.refs[0] ?? "")?.refs[0];
    if (!product || records.get(product)?.type !== "PRODUCT") throw new Error("STEP writer output has no PRODUCT metadata record");
    names.set(product, name);
  }
  for (const { type, refs } of records.values()) {
    if (type !== "SHAPE_DEFINITION_REPRESENTATION") continue;
    const name = definitions.get(records.get(refs[0]!)?.refs[0] ?? "");
    const shape = records.get(refs[1]!);
    if (!name || !shape) continue;
    names.set(refs[1]!, name);
    for (const item of shape.refs) if (records.get(item)?.type === "MANIFOLD_SOLID_BREP") names.set(item, name);
  }

  return step
    .replace(new RegExp(`(\\bFILE_NAME\\s*\\(\\s*)${STEP_LITERAL}`), (_, start: string) => `${start}'${stepString(assemblyName)}'`)
    .replace(ASSEMBLY_RECORD, (record, id: string, type: string) => {
      const name = names.get(id);
      if (name === undefined) return record;
      const literal = `'${stepString(name)}'`;
      const strings = new RegExp(`${STEP_LITERAL}(\\s*,\\s*)${STEP_LITERAL}`);
      if (type === "PRODUCT") return record.replace(strings, (_, comma: string) => `${literal}${comma}${literal}`);
      if (type === "NEXT_ASSEMBLY_USAGE_OCCURRENCE") {
        return record.replace(strings, (both, comma: string) => `${both.slice(0, both.indexOf(comma))}${comma}${literal}`);
      }
      return record.replace(new RegExp(STEP_LITERAL), () => literal);
    });
}

/**
 * Serialises the current model.
 *
 * STEP is written from the kernel's own boundary representation, so exact surfaces
 * survive the round trip. STL is a triangulation and is lossy by definition — it is for
 * manufacturing hand-off, not for re-importing as an editable body.
 *
 * STEP export deliberately goes through `shape.blobSTEP()` rather than replicad's
 * module-level `exportSTEP()`. The two are not equivalent under the hood: `exportSTEP()`
 * builds a throwaway XCAF assembly document and cleans it up via a `FinalizationRegistry`,
 * which is not deterministic — the browser can run that finalizer arbitrarily long after
 * the call returns, and when it does, it double-frees an internal OpenCascade work-session
 * object shared between two of the finalized wrappers. Confirmed by forcing GC after a
 * single export in Node (`node --expose-gc`): the *next* kernel call throws
 * `RuntimeError: memory access out of bounds`, and the corruption is not scoped to
 * STEP export — it can take down unrelated kernel calls afterwards. `shape.blobSTEP()`
 * writes a single shape with the plain (non-CAF) `STEPControl_Writer` and deletes every
 * OpenCascade object it touches synchronously before returning, the same safe pattern
 * `importSTEP`/`importSTL`/`blobSTL` already use. That was verified stable under the same
 * repeated-export-then-forced-GC stress test that broke `exportSTEP()`.
 */
export async function exportModel(
  format: ExportFormat,
  document: CadDocument,
  sketches: Record<string, Sketch>,
): Promise<Blob> {
  const features = document.features.slice(0, document.rollbackIndex);
  await initKernel();

  const result = rebuildDocumentSync(features, sketches);
  const failed = features.find((feature) => result.errors[feature.id]);
  if (failed) throw new Error(`${failed.name}: ${result.errors[failed.id]}`);
  const shape = getCurrentShape();
  if (!shape) throw new NoGeometryError();

  const exportable = shape as unknown as {
    blobSTEP: () => Blob;
    blobSTL: (options?: { binary?: boolean; tolerance?: number; angularTolerance?: number }) => Blob;
  };

  if (format === "step") {
    const blob = exportable.blobSTEP();
    return new Blob([nameStepModel(await blob.text(), document.name)], {
      type: blob.type || "application/step",
    });
  }

  return exportable.blobSTL({
    binary: format === "stl-binary",
    tolerance: 0.01,
    angularTolerance: 15,
  });
}

export type ImportFormat = "step" | "stl";

export function importFormatFromName(fileName: string): ImportFormat | null {
  const extension = fileName.split(".").pop()?.toLowerCase();
  if (extension === "step" || extension === "stp") return "step";
  if (extension === "stl") return "stl";
  return null;
}

/**
 * Converts the import to a B-Rep that can be embedded in the document.
 *
 * A STEP import keeps its exact surfaces and can take part in later boolean features. An
 * STL import is converted from triangles, so it arrives faceted — that is a property of
 * the format, not of the conversion.
 */
export async function importModel(fileName: string, data: ArrayBuffer): Promise<string> {
  await initKernel();

  const format = importFormatFromName(fileName);
  if (!format) {
    throw new Error(`Unsupported file type: ${fileName}`);
  }

  const blob = new Blob([data]);
  const shape = format === "step" ? await importSTEP(blob) : await importSTL(blob);

  try {
    return shape.serialize();
  } finally {
    shape.delete();
  }
}
