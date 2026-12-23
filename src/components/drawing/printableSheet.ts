import styles from "./DrawingSheet.module.css";

/**
 * A copy of the sheet for paper, one drawing millimetre to one real one. Made from what is
 * on screen rather than drawn a second time, so the two can't differ.
 */
export function printableCopy(sheet: SVGSVGElement, width: number, height: number): SVGSVGElement {
  const copy = sheet.cloneNode(true) as SVGSVGElement;
  copy.setAttribute("width", `${width}mm`);
  copy.setAttribute("height", `${height}mm`);
  copy.setAttribute("class", styles.printed!);
  copy.removeAttribute("style");
  // Open editors; what they hold has its own place on the sheet once they close.
  for (const editor of copy.querySelectorAll("foreignObject")) editor.remove();

  // The original is hidden while printing, and references into hidden content draw nothing.
  const own = (id: string) => `print-${id}`;
  for (const element of copy.querySelectorAll("[id]")) element.id = own(element.id);
  for (const element of copy.querySelectorAll("[fill^='url(#'], [clip-path^='url(#']")) {
    for (const name of ["fill", "clip-path"]) {
      const target = /^url\(#(.+)\)$/.exec(element.getAttribute(name) ?? "")?.[1];
      if (target) element.setAttribute(name, `url(#${own(target)})`);
    }
  }
  return copy;
}
