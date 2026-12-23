import type { SheetFrame } from "@/commands/freePlace";
import type { DrawingSheetData } from "@/types/document";
import { paperDimensions } from "@/types/drawingTemplates";

import { DEFAULT_SHEET_FORMAT_ID, useTemplateStore } from "./templateStore";

/** Between the border and the nearest view. */
const BORDER_CLEARANCE = 4;

/** What of a sheet's paper its border and title block leave for views. */
export function sheetFrame({ sheetFormatId }: Pick<DrawingSheetData, "sheetFormatId">): SheetFrame {
  const { sheetFormats, borders, titleBlocks } = useTemplateStore.getState();
  const format = sheetFormats.find(({ id }) => id === (sheetFormatId ?? DEFAULT_SHEET_FORMAT_ID)) ?? sheetFormats[0];
  const { width, height } = format ? paperDimensions(format.size, format.orientation) : { width: 420, height: 297 };
  const margin = borders.find(({ id }) => id === format?.borderTemplateId)?.margin ?? 0;
  const block = titleBlocks.find(({ id }) => id === format?.titleBlockTemplateId);
  const edge = margin + BORDER_CLEARANCE;
  return {
    inside: { left: edge, top: edge, right: width - edge, bottom: height - edge },
    titleBlock: block
      ? { left: width - margin - block.width, top: height - margin - block.height, right: width - margin, bottom: height - margin }
      : null,
  };
}
