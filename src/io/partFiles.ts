import type { CadDocument, DocumentKind } from "@/types/document";

import { validateSavedDocument, type SavedDocument } from "./documentValidation";

/** Extension of a saved MaBuCAD document — what Drawings and Assemblies pick their source
 * Part files by. */
export const PART_FILE_EXTENSION = "mabucad";

function parseSaved(text: string, label: string, kinds: readonly DocumentKind[], expected: string): SavedDocument {
  const result = validateSavedDocument(JSON.parse(text));
  if (!result.ok) throw new Error(`${label}: ${result.error}`);
  if (!kinds.includes(result.saved.document.kind)) throw new Error(`${label} is not a saved ${expected} document`);
  return result.saved;
}

/** Parses and validates a saved file that must be a Part — an Assembly's components are Parts.
 * Throws with `label` in the message. */
export const parseSavedPart = (text: string, label: string) => parseSaved(text, label, ["part"], "Part");

/** The same for what a Drawing can show: a Part or an Assembly. */
export const parseSavedModel = (text: string, label: string) =>
  parseSaved(text, label, ["part", "assembly"], "Part or Assembly");

/** The part's material: its Material row's name, or null while that is still the default. */
export function materialOf({ features }: CadDocument): string | null {
  const name = features.find((feature) => feature.kind === "material")?.name;
  return name && name !== "Material <not specified>" ? name : null;
}

/** "Bracket.mabucad" → "Bracket" — the base name an assembly component is labelled with. */
export function partBaseName(fileName: string): string {
  return fileName.replace(/\.(mabucad|json)$/i, "");
}
