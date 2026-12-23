import type { Edge } from "replicad";
import { Matrix4, Vector3 } from "three";

import type { DrawingPlace, DrawingPlaces } from "@/types/document";

import type { Solid } from "./rebuild";
import { edgeAxis, faceAxis, faceNames, topologyOf } from "./topology";
import type { SectionCut, ViewAxes } from "./viewAxes";

/**
 * The places of a model a drawing view shows and an annotation can hold on to: its corners,
 * edges, circles, the outlines of its round faces and, on a section, what the cut makes.
 *
 * A view's cached lines don't say which edge they came from, and the kernel draws a circle
 * seen from its side as a chain of short lines whose joints are nowhere on the model. Each
 * place here carries the names of the faces that make it (see `kernel/topology.ts`), so the
 * same one can be found again after the model has changed.
 */

/** One body of the drawn model, and where it stands. */
export interface PlacedSolid {
  solid: Solid;
  /** Assembly component it is; absent for a part. */
  component?: string;
  matrix?: Matrix4;
}

interface Named {
  faces: number[];
  near: number[];
}
interface Line extends Named {
  a: Vector3;
  b: Vector3;
}
interface Circle extends Named {
  centre: Vector3;
  axis: Vector3;
  radius: number;
  /** Start, middle and end of a part circle. */
  arc: [Vector3, Vector3, Vector3] | null;
}
interface Outline {
  lines: Line[];
  circles: Circle[];
  corners: { point: Vector3; faces: number[] }[];
  flat: number[];
  round: { face: number; point: Vector3; axis: Vector3; radius: number; from: number; to: number }[];
}

const SAME = 1e-6;
const outlines = new WeakMap<Solid, Outline>();

const pointOf = (edge: Edge, at: number) => new Vector3(...edge.pointAt(at).toTuple());

/** The solid's edges as geometry, in its own coordinates. */
function outlineOf(solid: Solid): Outline {
  const known = outlines.get(solid);
  if (known) return known;
  const { faces, edgeByHash } = topologyOf(solid);
  const outline: Outline = { lines: [], circles: [], corners: [], flat: [], round: [] };
  const corners = new Map<string, { point: Vector3; faces: Set<number> }>();

  for (const { edge, faces: sides, ends } of edgeByHash.values()) {
    const named = { faces: sides, near: ends };
    const [start, middle, end] = [pointOf(edge, 0), pointOf(edge, 0.5), pointOf(edge, 1)];
    const closed = start.distanceTo(end) < SAME;
    // The seam where a round face closes on itself is not an edge anyone sees.
    const seam = sides.length === 1 && edge.geomType === "LINE";
    if (seam) continue;
    if (!closed) {
      for (const point of [start, end]) {
        const key = point.toArray().map((value) => Math.round(value * 1e5) + 0).join();
        if (!corners.has(key)) corners.set(key, { point, faces: new Set() });
      }
    }
    if (edge.geomType === "LINE") outline.lines.push({ ...named, a: start, b: end });
    const axis = edge.geomType === "CIRCLE" ? edgeAxis(edge) : null;
    if (axis) {
      const centre = new Vector3(...axis.point);
      const arc: Circle["arc"] = closed ? null : [start, middle, end];
      outline.circles.push({
        ...named,
        centre,
        axis: new Vector3(...axis.direction).normalize(),
        radius: centre.distanceTo(start),
        arc,
      });
    }
  }

  for (const { edge, faces: sides } of edgeByHash.values()) {
    for (const at of [0, 1]) {
      const key = pointOf(edge, at).toArray().map((value) => Math.round(value * 1e5) + 0).join();
      sides.forEach((side) => corners.get(key)?.faces.add(side));
    }
  }
  outline.corners = [...corners.values()].map(({ point, faces: around }) => ({ point, faces: [...around] }));

  faces.forEach((face, index) => {
    if (face.geomType === "PLANE") outline.flat.push(index);
    const axis = face.geomType === "CYLINDRE" ? faceAxis(face) : null;
    if (!axis) return;
    const point = new Vector3(...axis.point);
    const direction = new Vector3(...axis.direction).normalize();
    const rims = face.edges.flatMap((edge) => [pointOf(edge, 0), pointOf(edge, 0.5), pointOf(edge, 1)]);
    if (rims.length === 0) return;
    const heights = rims.map((rim) => rim.clone().sub(point).dot(direction));
    const radius = rims[0]!.clone().sub(point).addScaledVector(direction, -heights[0]!).length();
    outline.round.push({ face: index, point, axis: direction, radius, from: Math.min(...heights), to: Math.max(...heights) });
  });

  outlines.set(solid, outline);
  return outline;
}

/** Whether a circle's arc reaches the point lying in direction `out` from its centre. */
function reaches({ centre, arc }: Circle, out: Vector3): boolean {
  if (!arc) return true;
  const [start, middle] = arc.map((point) => point.clone().sub(centre));
  return out.angleTo(middle!) <= start!.angleTo(middle!) + 1e-6;
}

/** Enough names to know a face by without copying hundreds of pattern instances. */
const MAX_NAMES = 6;
const MAX_NEAR = 12;

export function buildPlaces(
  bodies: readonly PlacedSolid[],
  axes: ViewAxes,
  { originX, originY }: { originX: number; originY: number },
  cut?: SectionCut,
): DrawingPlaces {
  const names: string[] = [];
  const indexOf = new Map<string, number>();
  const nameIndex = (name: string) => {
    let index = indexOf.get(name);
    if (index === undefined) indexOf.set(name, (index = names.push(name) - 1));
    return index;
  };
  const found: { place: DrawingPlace; depth: number }[] = [];

  const right = new Vector3(...axes.xAxis);
  const up = new Vector3(...axes.yAxis);
  const toViewer = new Vector3(...axes.direction);
  const round = (value: number) => Math.round(value * 1e5) / 1e5 + 0;
  /** As in the cached paths: Y runs down, from the view's bottom at 0. */
  const flat = (point: Vector3) => [round(point.dot(right) - originX), round(originY - point.dot(up))] as const;
  /** Which of two opposite points it is, told by how the view shows them: the right one, or
   * the upper when they are one above the other. */
  const sideOf = (out: Vector3): 1 | -1 => {
    const x = out.dot(right);
    return (Math.abs(x) > 1e-6 ? x : out.dot(up)) > 0 ? 1 : -1;
  };

  const cutNormal = cut && new Vector3(+(cut.axis === "x"), +(cut.axis === "y"), +(cut.axis === "z"));
  if (cutNormal && !cut!.keepPositiveSide) cutNormal.negate();
  const cutAt = cut ? (cut.keepPositiveSide ? cut.offset : -cut.offset) : 0;
  /** How far into the kept half a point lies. */
  const inside = (point: Vector3) => (cutNormal ? point.dot(cutNormal) - cutAt : 0);

  for (const { solid, component, matrix } of bodies) {
    const outline = outlineOf(solid);
    const faceList = faceNames(solid);
    const topology = topologyOf(solid);
    const at = (point: Vector3) => (matrix ? point.clone().applyMatrix4(matrix) : point);
    const along = (direction: Vector3) => (matrix ? direction.clone().transformDirection(matrix) : direction);
    const facesFor = (faces: readonly number[]) =>
      faces.map((face) => faceList[face]!.slice(0, MAX_NAMES).map(nameIndex));
    const nearFor = (faces: readonly number[]) =>
      faces.flatMap((face) => faceList[face]!.slice(0, 2)).slice(0, MAX_NEAR).map(nameIndex);

    const add = (
      kind: DrawingPlace["kind"],
      points: Vector3[],
      { faces, near }: Named,
      extra: Partial<Pick<DrawingPlace, "side" | "ofRadius" | "arc">> & { radius?: number } = {},
    ) => {
      const { radius, ...rest } = extra;
      found.push({
        depth: Math.max(...points.map((point) => point.dot(toViewer))),
        place: {
          kind,
          at: [...points.flatMap(flat), ...(radius === undefined ? [] : [round(radius)])],
          faces: facesFor(faces),
          ...(near.length > 0 ? { near: nearFor(near) } : {}),
          ...(component === undefined ? {} : { part: nameIndex(component) }),
          ...rest,
        },
      });
    };
    const addLine = (
      kind: DrawingPlace["kind"],
      a: Vector3,
      b: Vector3,
      named: Named,
      extra?: Parameters<typeof add>[3],
    ) => {
      const [[x1, y1], [x2, y2]] = [flat(a), flat(b)];
      if (Math.hypot(x2 - x1, y2 - y1) < 1e-4) return;
      // Always the same way round, whichever way the kernel happens to run the edge.
      const forward = Math.abs(x2 - x1) > 1e-4 ? x2 > x1 : y2 > y1;
      add(kind, forward ? [a, b] : [b, a], named, extra);
    };

    /** Where each face's edges go through the cut. */
    const crossings = new Map<number, Vector3[]>();
    const crosses = (point: Vector3, faces: readonly number[]) => {
      for (const face of faces) crossings.set(face, [...(crossings.get(face) ?? []), point]);
    };

    for (const line of outline.lines) {
      let [a, b] = [at(line.a), at(line.b)];
      const [da, db] = [inside(a), inside(b)];
      if (cutNormal) {
        if (Math.abs(da) < SAME) crosses(a, line.faces);
        if (Math.abs(db) < SAME) crosses(b, line.faces);
        if (Math.max(da, db) < -SAME) continue;
        if (Math.min(da, db) < -SAME) {
          if (Math.max(da, db) < SAME) continue;
          const through = a.clone().lerp(b, da / (da - db));
          crosses(through, line.faces);
          add("cut", [through], line);
          if (da < 0) a = through;
          else b = through;
        }
      }
      addLine("edge", a, b, line);
    }

    for (const circle of outline.circles) {
      const placed: Circle = {
        ...circle,
        centre: at(circle.centre),
        axis: along(circle.axis),
        arc: circle.arc && (circle.arc.map(at) as NonNullable<Circle["arc"]>),
      };
      const { centre, axis, radius, arc } = placed;
      const drawn: Vector3[] = arc ? [arc[0], arc[2]].filter((end) => inside(end) > -SAME) : [];

      if (cutNormal) {
        const slope = cutNormal.clone().addScaledVector(axis, -cutNormal.dot(axis));
        const steep = slope.length();
        const away = steep > 1e-6 ? -inside(centre) / steep : Infinity;
        if (Math.abs(away) < radius - SAME) {
          slope.divideScalar(steep);
          const across = axis.clone().cross(slope).normalize();
          const half = Math.sqrt(radius * radius - away * away);
          for (const sign of [1, -1]) {
            const out = slope.clone().multiplyScalar(away).addScaledVector(across, sign * half);
            if (!reaches(placed, out)) continue;
            const point = centre.clone().add(out);
            crosses(point, circle.faces);
            add("cut", [point], circle, { side: sideOf(across.clone().multiplyScalar(sign)), ofRadius: round(radius) });
            drawn.push(point);
          }
        }
      }

      const facing = Math.abs(axis.dot(toViewer));
      if (facing > 1 - 1e-9) {
        if (inside(centre) < -SAME) continue;
        const angle = (point: Vector3) => {
          const [[x, y], [cx, cy]] = [flat(point), flat(centre)];
          return round(Math.atan2(y - cy, x - cx));
        };
        add("circle", [centre], circle, { radius, ...(arc ? { arc: arc.map(angle) as [number, number, number] } : {}) });
      } else if (facing < 1e-9) {
        const out = axis.clone().cross(toViewer).normalize();
        for (const sign of [1, -1]) {
          const reach = out.clone().multiplyScalar(sign);
          const rim = centre.clone().addScaledVector(reach, radius);
          if (inside(rim) < -SAME || !reaches(placed, reach)) continue;
          add("rim", [rim], circle, { side: sideOf(reach), ofRadius: round(radius) });
          drawn.push(rim);
        }
        drawn.sort((p, q) => p.dot(out) - q.dot(out));
        if (drawn.length > 1) addLine("edge", drawn[0]!, drawn[drawn.length - 1]!, circle);
      }
    }

    for (const { face, point, axis, radius, from, to } of outline.round) {
      const [middle, direction] = [at(point), along(axis)];
      const named = { faces: [face], near: topology.neighbours[face]! };
      const on = (out: Vector3, height: number) => middle.clone().add(out).addScaledVector(direction, height);
      if (Math.abs(direction.dot(toViewer)) < 1e-9) {
        const out = direction.clone().cross(toViewer).normalize();
        // A part of a cylinder shows an outline only where it is seen edge-on.
        const own = outline.circles.filter((circle) => circle.faces.includes(face)).map((circle) => ({
          ...circle,
          centre: at(circle.centre),
          arc: circle.arc && (circle.arc.map(at) as NonNullable<Circle["arc"]>),
        }));
        for (const sign of [1, -1]) {
          const reach = out.clone().multiplyScalar(sign);
          if (own.length > 0 && !own.some((circle) => reaches(circle, reach))) continue;
          const edge = reach.clone().multiplyScalar(radius);
          if (inside(on(edge, from)) < -SAME) continue;
          addLine("outline", on(edge, from), on(edge, to), named, { side: sideOf(reach), ofRadius: round(radius) });
        }
      }
      if (cutNormal && Math.abs(direction.dot(cutNormal)) < 1e-9) {
        const across = direction.clone().cross(cutNormal).normalize();
        for (const sign of [1, -1]) {
          const points = (crossings.get(face) ?? []).filter((p) => sign * p.clone().sub(middle).dot(across) > SAME);
          for (const [a, b] of pairsAlong(points, direction)) {
            addLine("trace", a, b, named, {
              side: sideOf(across.clone().multiplyScalar(sign)),
              ofRadius: round(radius),
            });
          }
        }
      }
    }

    if (cutNormal) {
      for (const face of outline.flat) {
        const points = crossings.get(face) ?? [];
        const farthest = points.reduce((best, p) => (p.distanceTo(points[0]!) > best.distanceTo(points[0]!) ? p : best), points[0]!);
        if (points.length < 2 || farthest.distanceTo(points[0]!) < SAME) continue;
        const direction = farthest.clone().sub(points[0]!).normalize();
        for (const [a, b] of pairsAlong(points, direction)) {
          addLine("trace", a, b, { faces: [face], near: topology.neighbours[face]! });
        }
      }
    }

    for (const corner of outline.corners) {
      const point = at(corner.point);
      if (inside(point) > -SAME) add("corner", [point], { faces: corner.faces, near: [] });
    }
  }

  // Nearest to the viewer first: of several places drawn on one spot, that is the one meant.
  found.sort((a, b) => (Math.abs(a.depth - b.depth) < SAME ? 0 : b.depth - a.depth));
  return { origin: [originX, originY], names, list: found.map(({ place }) => place) };
}

/** Points where a line enters and leaves a face, as the pieces inside it. */
function pairsAlong(points: readonly Vector3[], direction: Vector3): [Vector3, Vector3][] {
  const sorted = [...points].sort((a, b) => a.dot(direction) - b.dot(direction));
  const distinct = sorted.filter((point, i) => i === 0 || point.distanceTo(sorted[i - 1]!) > SAME);
  if (distinct.length < 2) return [];
  if (distinct.length % 2 === 1) return [[distinct[0]!, distinct[distinct.length - 1]!]];
  return distinct.flatMap((point, i): [Vector3, Vector3][] => (i % 2 === 0 ? [[point, distinct[i + 1]!]] : []));
}
