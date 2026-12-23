/**
 * Stable references to a face or an edge of the part.
 *
 * The kernel numbers faces and edges afresh on every rebuild, so neither an index nor a
 * position survives an edit. What does survive is where a face *came from*: "the side that
 * line `l1` of Boss-Extrude1's sketch swept out". `kernel/topology.ts` gives every face such
 * a name and carries it through each boolean, fillet, shell and pattern. An edge is named by
 * the faces that meet at it.
 */
export interface TopoRef {
  kind: "face" | "edge";
  /** Where it was when picked, world space. Decides only between equally good matches. */
  point: [number, number, number];
  /** Which way its axis or normal pointed when picked, so a direction taken from it keeps
   * its sense. */
  direction?: [number, number, number];
  /** The names of a face, or of each face meeting at an edge. A face has several names when
   * operations merged several faces into it; any one in common identifies it. Empty for a
   * pick stored before names existed, which is matched by position. */
  names: string[][];
  /** Names of the faces around it, which tell apart the pieces of a face or edge that a
   * later feature split. */
  near: string[];
}

/** One face or edge of a current body, as something a reference could mean. */
export interface TopoCandidate {
  names: readonly (readonly string[])[];
  near: readonly string[];
  /** Distance from the reference's point. A function because most candidates never need it. */
  distance: () => number;
}

/** Enough names to survive a merge being undone, without copying hundreds of pattern
 * instances into the document. */
const MAX_NAMES = 6;
const MAX_NEAR = 24;

export function makeTopoRef(
  kind: TopoRef["kind"],
  point: [number, number, number],
  names: readonly (readonly string[])[],
  near: readonly string[],
  direction?: readonly [number, number, number],
): TopoRef {
  return {
    kind,
    point,
    ...(direction ? { direction: [...direction] as [number, number, number] } : {}),
    names: names.map((side) => side.slice(0, MAX_NAMES)),
    near: near.slice(0, MAX_NEAR),
  };
}

/** A Fillet/Chamfer's picks, including those an older document stored as bare points. */
export function pickedEdgeRefs(parameters: {
  edgeRefs?: TopoRef[];
  edgePoints?: [number, number, number][];
}): TopoRef[] {
  if (parameters.edgeRefs) return parameters.edgeRefs;
  return (parameters.edgePoints ?? []).map((point) => ({ kind: "edge", point, names: [], near: [] }));
}

/** Whether a reference carries names, rather than only a position from an older document. */
export const isNamed = (ref: TopoRef): boolean => ref.names.length > 0 && ref.names.every((side) => side.length > 0);

const overlap = (a: readonly string[], b: readonly string[]): number => {
  let shared = 0;
  for (const name of a) if (b.includes(name)) shared += 1;
  return shared;
};

function sameSides(a: readonly (readonly string[])[], b: readonly (readonly string[])[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 1) return overlap(a[0]!, b[0]!) > 0;
  return (
    (overlap(a[0]!, b[0]!) > 0 && overlap(a[1]!, b[1]!) > 0) || (overlap(a[0]!, b[1]!) > 0 && overlap(a[1]!, b[0]!) > 0)
  );
}

/**
 * The index of the candidate a named reference means, or -1 when it is gone. When a face or
 * edge was split into several pieces, the piece with the most original neighbours wins, then
 * the one nearest to the original pick.
 */
export function matchTopoRef(ref: TopoRef, candidates: readonly TopoCandidate[]): number {
  let best = -1;
  let bestShared = -1;
  candidates.forEach((candidate, index) => {
    if (!sameSides(ref.names, candidate.names)) return;
    const shared = overlap(ref.near, candidate.near);
    if (
      best === -1 ||
      shared > bestShared ||
      (shared === bestShared && candidate.distance() < candidates[best]!.distance())
    ) {
      best = index;
      bestShared = shared;
    }
  });
  return best;
}
