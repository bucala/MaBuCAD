import { useEffect, useRef } from "react";

import { useDocumentStore } from "@/state/documentStore";
import { useDrawingToolStore } from "@/state/drawingToolStore";

import styles from "./SheetPrint.module.css";

/**
 * Sends a drawing sheet to the system print dialog, which also saves PDFs. The page is made
 * exactly the size of the sheet and without margins, so at 100 % a 1:1 view measures true
 * on paper. Lines and text stay vector.
 */
export function SheetPrint() {
  const job = useDrawingToolStore((state) => state.sheetPrint);
  const setSheetPrint = useDrawingToolStore((state) => state.setSheetPrint);
  const pageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!job) return;
    pageRef.current?.replaceChildren(job.sheet);

    // `@page` can't be set from an element's style, and the packaged app's content policy
    // is no place for injected <style> tags.
    const pageSize = new CSSStyleSheet();
    pageSize.replaceSync(`@page { size: ${job.width}mm ${job.height}mm; margin: 0; }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, pageSize];
    // The dialog offers the page's title as the name of the PDF.
    const title = document.title;
    document.title = useDocumentStore.getState().document.name;

    const finish = () => setSheetPrint(null);
    window.addEventListener("afterprint", finish);
    const timer = setTimeout(() => window.print());
    return () => {
      clearTimeout(timer);
      window.removeEventListener("afterprint", finish);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== pageSize);
      document.title = title;
    };
  }, [job, setSheetPrint]);

  if (!job) return null;
  return <div ref={pageRef} data-testid="sheet-print" className={styles.page} />;
}
