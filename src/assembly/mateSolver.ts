import { Quaternion, Vector3 } from "three";

import type { ComponentTransform } from "@/types/document";

/**
 * Places rigid components so that their mates hold.
 *
 * Every free component has six unknowns: a shift and a small turn about its own middle. Turns
 * are scaled by a length typical for the assembly, so all unknowns and all errors are in
 * millimetres. The damped least-squares step is the *smallest* one that satisfies the mates,
 * which is what keeps a component where it was in every direction its mates leave free.
 */

/** A flat face (point and outward normal) or a line (an edge, or a round face's axis). */
export interface MateGeometry {
  shape: "plane" | "line";
  point: Vector3;
  direction: Vector3;
}

export interface SolverBody {
  id: string;
  transform: ComponentTransform;
  fixed: boolean;
  /** Middle of the part in its own coordinates; the point it turns about. */
  centre: Vector3;
}

interface MateBase {
  id: string;
  a: string;
  b: string;
}

/** A mate between two picked faces or edges, in each component's own coordinates. */
export interface PairMate extends MateBase {
  kind: "coincident" | "concentric" | "parallel" | "distance" | "angle";
  geometryA: MateGeometry;
  geometryB: MateGeometry;
  /** Whether the two directions point the same way, rather than at each other. */
  aligned: boolean;
  /** Millimetres for a distance, degrees for an angle. */
  value: number;
}

export interface LockMate extends MateBase {
  kind: "lock";
  /** Where `b` sits, in `a`'s coordinates. */
  offset: ComponentTransform;
}

export type SolverMate = PairMate | LockMate;

export interface SolveResult {
  /** New transforms, only for the components that moved. */
  transforms: Map<string, ComponentTransform>;
  /** Mates of the groups no placement was found for. Those groups stay where they were. */
  unsolved: string[];
}

/** How far (mm) a mate may be off and still count as holding. */
export const MATE_TOLERANCE = 1e-6;
const MAX_ITERATIONS = 60;
/** Step for the central differences; residuals are close to quadratic, so it can be large. */
const PROBE = 1e-4;
const RANK_TOLERANCE = 1e-6;
/** Longest turn in one step, in radians — the linear model means nothing beyond it. */
const MAX_TURN = 0.8;

interface Pose {
  centre: Vector3;
  turn: Quaternion;
}

/** What a residual reads from one body: points and directions, in world space. */
interface Attached {
  points: Vector3[];
  directions: Vector3[];
}

interface Equation {
  mate: SolverMate;
  localA: Attached;
  localB: Attached;
  residual: (a: Attached, b: Attached) => number[];
}

const poseOf = (body: SolverBody): Pose => {
  const turn = new Quaternion(...body.transform.quaternion).normalize();
  return { turn, centre: body.centre.clone().applyQuaternion(turn).add(new Vector3(...body.transform.position)) };
};

const transformOf = (body: SolverBody, { centre, turn }: Pose): ComponentTransform => ({
  position: centre.clone().sub(body.centre.clone().applyQuaternion(turn)).toArray(),
  quaternion: [turn.x, turn.y, turn.z, turn.w],
});

/** Moves what is attached to a body to world space. */
function place(attached: Attached, body: SolverBody, { centre, turn }: Pose): Attached {
  return {
    points: attached.points.map((point) => point.clone().sub(body.centre).applyQuaternion(turn).add(centre)),
    directions: attached.directions.map((direction) => direction.clone().applyQuaternion(turn)),
  };
}

function equationFor(mate: SolverMate, bodies: ReadonlyMap<string, SolverBody>, size: number): Equation {
  if (mate.kind === "lock") {
    // Three points not on one line fix a rigid body completely.
    const { centre } = bodies.get(mate.b)!;
    const onB = [
      centre.clone(),
      centre.clone().add(new Vector3(size, 0, 0)),
      centre.clone().add(new Vector3(0, size, 0)),
    ];
    const turn = new Quaternion(...mate.offset.quaternion).normalize();
    const shift = new Vector3(...mate.offset.position);
    return {
      mate,
      localA: { points: onB.map((point) => point.clone().applyQuaternion(turn).add(shift)), directions: [] },
      localB: { points: onB, directions: [] },
      residual: (a, b) => a.points.flatMap((point, i) => b.points[i]!.clone().sub(point).toArray()),
    };
  }

  const { geometryA, geometryB, value } = mate;
  const attach = ({ point, direction }: MateGeometry): Attached => ({
    points: [point],
    directions: [direction.clone().normalize()],
  });
  const sense = mate.aligned ? 1 : -1;
  const mixed = geometryA.shape !== geometryB.shape;
  const planeIsA = geometryA.shape === "plane";
  const lines = !mixed && !planeIsA;

  /** Two directions made equal. The difference, unlike a cross product, is not also zero
   * when they point opposite ways. */
  const sameWay = (da: Vector3, db: Vector3) =>
    da
      .clone()
      .addScaledVector(db, -sense)
      .multiplyScalar(size)
      .toArray();
  /** Parallel, whatever is being compared: a line parallel to a plane is square to its normal. */
  const parallel = (da: Vector3, db: Vector3) => (mixed ? [size * da.dot(db)] : sameWay(da, db));

  const residual = ({ points: [pa], directions: [da] }: Attached, { points: [pb], directions: [db] }: Attached) => {
    const across = pb!.clone().sub(pa!);
    const offPlane = planeIsA ? across.dot(da!) : -across.dot(db!);
    const offLine = across.clone().addScaledVector(da!, -across.dot(da!));

    switch (mate.kind) {
      case "parallel":
        return parallel(da!, db!);
      case "coincident":
      case "concentric":
        return [...parallel(da!, db!), ...(lines ? offLine.toArray() : [offPlane])];
      case "distance":
        return [
          ...parallel(da!, db!),
          ...(!lines ? [offPlane - value] : Math.abs(value) < 1e-9 ? offLine.toArray() : [offLine.length() - Math.abs(value)]),
        ];
      case "angle": {
        // The angle to a plane is measured from its surface, not from its normal.
        const wanted = ((mixed ? 90 - value : value) * Math.PI) / 180;
        const other = db!.clone().multiplyScalar(sense);
        if (Math.abs(Math.sin(wanted)) < 1e-9) {
          return da!.clone().addScaledVector(other, -Math.cos(wanted)).multiplyScalar(size).toArray();
        }
        return [size * (Math.atan2(da!.clone().cross(other).length(), da!.dot(other)) - wanted)];
      }
    }
  };
  return { mate, localA: attach(geometryA), localB: attach(geometryB), residual };
}

/** The six derivatives of a mate's residual with respect to one of its bodies. */
function derivatives(
  attached: Attached,
  centre: Vector3,
  size: number,
  evaluate: (moved: Attached) => number[],
): number[][] {
  return Array.from({ length: 6 }, (_, column) => {
    const axis = new Vector3(+(column % 3 === 0), +(column % 3 === 1), +(column % 3 === 2));
    const at = (step: number) =>
      evaluate(
        column < 3
          ? { ...attached, points: attached.points.map((point) => point.clone().addScaledVector(axis, step)) }
          : {
              points: attached.points.map((point) =>
                point.clone().addScaledVector(axis.clone().cross(point.clone().sub(centre)), step / size),
              ),
              directions: attached.directions.map((direction) =>
                direction.clone().addScaledVector(axis.clone().cross(direction), step / size),
              ),
            },
      );
    const forward = at(PROBE);
    const backward = at(-PROBE);
    return forward.map((value, row) => (value - backward[row]!) / (2 * PROBE));
  });
}

/** The same mate, asking only that the component is turned the right way. */
function turnEquation(mate: SolverMate, bodies: ReadonlyMap<string, SolverBody>, size: number): Equation {
  if (mate.kind !== "lock") {
    return equationFor(mate.kind === "angle" ? mate : { ...mate, kind: "parallel" }, bodies, size);
  }
  const equation = equationFor(mate, bodies, size);
  const fromFirst = ({ points }: Attached) => points.slice(1).map((point) => point.clone().sub(points[0]!));
  return {
    ...equation,
    residual: (a, b) => {
      const wanted = fromFirst(a);
      return fromFirst(b).flatMap((arm, i) => arm.sub(wanted[i]!).toArray());
    },
  };
}

/** One connected set of mates, and which of its bodies may move — and whether only by
 * turning, only by shifting, or both. */
class System {
  readonly equations: Equation[];
  private readonly columns: Map<string, number>;

  constructor(
    private readonly bodies: ReadonlyMap<string, SolverBody>,
    mates: readonly SolverMate[],
    readonly free: readonly string[],
    private readonly size: number,
    private readonly motion: "turn" | "shift" | "both" = "both",
  ) {
    this.equations = mates.map((mate) => (motion === "turn" ? turnEquation : equationFor)(mate, bodies, size));
    this.columns = new Map(free.map((id, index) => [id, index * 6]));
  }

  private placed({ mate, localA, localB }: Equation, poses: ReadonlyMap<string, Pose>): [Attached, Attached] {
    return [
      place(localA, this.bodies.get(mate.a)!, poses.get(mate.a)!),
      place(localB, this.bodies.get(mate.b)!, poses.get(mate.b)!),
    ];
  }

  residuals(poses: ReadonlyMap<string, Pose>): number[] {
    return this.equations.flatMap((equation) => equation.residual(...this.placed(equation, poses)));
  }

  jacobian(poses: ReadonlyMap<string, Pose>): Float64Array[] {
    const rows: Float64Array[] = [];
    for (const equation of this.equations) {
      const [a, b] = this.placed(equation, poses);
      const block = equation.residual(a, b).map(() => new Float64Array(this.free.length * 6));
      const sides = [
        [equation.mate.a, a, (moved: Attached) => equation.residual(moved, b)],
        [equation.mate.b, b, (moved: Attached) => equation.residual(a, moved)],
      ] as const;
      for (const [id, attached, evaluate] of sides) {
        const start = this.columns.get(id);
        if (start === undefined) continue;
        derivatives(attached, poses.get(id)!.centre, this.size, evaluate).forEach((column, offset) => {
          if (this.motion === (offset < 3 ? "turn" : "shift")) return;
          column.forEach((value, row) => {
            block[row]![start + offset]! += value;
          });
        });
      }
      rows.push(...block);
    }
    return rows;
  }

  private stepped(poses: ReadonlyMap<string, Pose>, step: Float64Array): Map<string, Pose> {
    const next = new Map(poses);
    this.free.forEach((id, index) => {
      const pose = poses.get(id)!;
      const at = index * 6;
      const turn = new Vector3(step[at + 3], step[at + 4], step[at + 5]).divideScalar(this.size);
      const angle = turn.length();
      next.set(id, {
        centre: pose.centre.clone().add(new Vector3(step[at], step[at + 1], step[at + 2])),
        turn:
          angle > 0
            ? new Quaternion().setFromAxisAngle(turn.divideScalar(angle), angle).multiply(pose.turn).normalize()
            : pose.turn,
      });
    });
    return next;
  }

  /** Levenberg–Marquardt from `start`; null when it settles on something that doesn't hold. */
  solve(start: ReadonlyMap<string, Pose>): ReadonlyMap<string, Pose> | null {
    let poses = start;
    let residuals = this.residuals(poses);
    let error = squaredNorm(residuals);
    let damping = 1e-9;

    for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
      if (residuals.every((value) => Math.abs(value) < MATE_TOLERANCE)) return poses;
      if (this.free.length === 0) return null;

      const jacobian = this.jacobian(poses);
      let improved = false;
      while (damping < 1e3) {
        const step = dampedStep(jacobian, residuals, damping);
        const turn = Math.max(...step.map((value, i) => (i % 6 > 2 ? Math.abs(value) : 0))) / this.size;
        if (turn > MAX_TURN) step.forEach((value, i) => (step[i] = (value * MAX_TURN) / turn));

        const candidate = this.stepped(poses, step);
        const nextResiduals = this.residuals(candidate);
        const nextError = squaredNorm(nextResiduals);
        if (nextError < error * (1 - 1e-6)) {
          poses = candidate;
          residuals = nextResiduals;
          error = nextError;
          damping = Math.max(damping / 10, 1e-9);
          improved = true;
          break;
        }
        damping = damping * 10;
      }
      if (!improved) return null;
    }
    return null;
  }

  /** Starting points to try when the first one leads nowhere — above all when a component
   * faces exactly the wrong way, from where every direction looks equally bad. */
  *restarts(start: ReadonlyMap<string, Pose>): Generator<ReadonlyMap<string, Pose>> {
    const axes = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];
    for (const equation of this.equations) {
      const [direction] = this.placed(equation, start)[0].directions;
      if (!direction || equation.residual(...this.placed(equation, start)).every((v) => Math.abs(v) < MATE_TOLERANCE)) {
        continue;
      }
      const square = axes
        .map((axis) => axis.clone().addScaledVector(direction, -axis.dot(direction)))
        .filter((axis) => axis.lengthSq() > 0.1)
        .map((axis) => axis.normalize());
      axes.unshift(...square);
      break;
    }
    for (const id of this.free) {
      const pose = start.get(id)!;
      for (const axis of axes) {
        for (const angle of [Math.PI / 2, -Math.PI / 2]) {
          const turn = new Quaternion().setFromAxisAngle(axis, angle).multiply(pose.turn);
          yield new Map(start).set(id, { centre: pose.centre, turn });
        }
      }
    }
  }

  /** The nearest solution over all restarts. */
  solveFromAnywhere(poses: ReadonlyMap<string, Pose>): ReadonlyMap<string, Pose> | null {
    let nearest: ReadonlyMap<string, Pose> | null = null;
    let shortest = Infinity;
    for (const start of this.restarts(poses)) {
      const candidate = this.solve(start);
      const travel = candidate ? this.travel(poses, candidate) : Infinity;
      if (travel < shortest * (1 - 1e-6)) {
        nearest = candidate;
        shortest = travel;
      }
    }
    return nearest;
  }

  /** How far a solution is from where the components started. */
  travel(from: ReadonlyMap<string, Pose>, to: ReadonlyMap<string, Pose>): number {
    let total = 0;
    for (const id of this.free) {
      const [a, b] = [from.get(id)!, to.get(id)!];
      total += a.centre.distanceToSquared(b.centre) + (this.size * a.turn.angleTo(b.turn)) ** 2;
    }
    return total;
  }
}

const squaredNorm = (values: readonly number[]) => values.reduce((sum, value) => sum + value * value, 0);

/** Solves (JᵀJ + λI)·step = −Jᵀr by Cholesky. The damping makes the matrix invertible, and
 * picks the shortest step, whatever the mates leave free or say twice. */
function dampedStep(jacobian: readonly Float64Array[], residuals: readonly number[], damping: number): Float64Array {
  const n = jacobian[0]!.length;
  const normal = Array.from({ length: n }, () => new Float64Array(n));
  const right = new Float64Array(n);
  jacobian.forEach((row, index) => {
    for (let i = 0; i < n; i += 1) {
      if (row[i] === 0) continue;
      right[i]! -= row[i]! * residuals[index]!;
      for (let j = 0; j <= i; j += 1) normal[i]![j]! += row[i]! * row[j]!;
    }
  });
  let largest = 0;
  for (let i = 0; i < n; i += 1) largest = Math.max(largest, normal[i]![i]!);
  const shift = damping * (largest || 1);

  for (let i = 0; i < n; i += 1) {
    const row = normal[i]!;
    row[i]! += shift;
    for (let j = 0; j <= i; j += 1) {
      let sum = row[j]!;
      for (let k = 0; k < j; k += 1) sum -= row[k]! * normal[j]![k]!;
      row[j] = i === j ? Math.sqrt(Math.max(sum, shift * 1e-3)) : sum / normal[j]![j]!;
    }
  }
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < i; k += 1) right[i]! -= normal[i]![k]! * right[k]!;
    right[i]! /= normal[i]![i]!;
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let k = i + 1; k < n; k += 1) right[i]! -= normal[k]![i]! * right[k]!;
    right[i]! /= normal[i]![i]!;
  }
  return right;
}

/** Splits mates into sets that share a movable component; a fixed one passes nothing on. */
function groupMates(bodies: ReadonlyMap<string, SolverBody>, mates: readonly SolverMate[]) {
  const parent = new Map<string, string>();
  const root = (id: string): string => {
    const up = parent.get(id) ?? id;
    if (up === id) return id;
    const top = root(up);
    parent.set(id, top);
    return top;
  };
  const isFree = (id: string) => !bodies.get(id)!.fixed;
  for (const { a, b } of mates) if (isFree(a) && isFree(b)) parent.set(root(a), root(b));

  const groups = new Map<string, { mates: SolverMate[]; free: Set<string> }>();
  for (const mate of mates) {
    const free = [mate.a, mate.b].filter(isFree);
    const key = free.length > 0 ? root(free[0]!) : `fixed:${mate.id}`;
    const group = groups.get(key) ?? { mates: [], free: new Set() };
    group.mates.push(mate);
    free.forEach((id) => group.free.add(id));
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** A length typical for these mates: how far their geometry sits from the parts' middles. */
function sizeOf(bodies: ReadonlyMap<string, SolverBody>, mates: readonly SolverMate[]): number {
  let size = 10;
  for (const mate of mates) {
    if (mate.kind === "lock") continue;
    size = Math.max(
      size,
      mate.geometryA.point.distanceTo(bodies.get(mate.a)!.centre),
      mate.geometryB.point.distanceTo(bodies.get(mate.b)!.centre),
    );
  }
  return size;
}

function prepare(bodyList: readonly SolverBody[], allMates: readonly SolverMate[]) {
  const bodies = new Map(bodyList.map((body) => [body.id, body]));
  const mates = allMates.filter(({ a, b }) => a !== b && bodies.has(a) && bodies.has(b));
  const poses = new Map(bodyList.map((body) => [body.id, poseOf(body)]));
  return { bodies, mates, poses };
}

/**
 * Moves components until every mate holds.
 *
 * - `place`: the `movers` go to the others, and only if that can't work does everything move.
 * - `drag`: the `movers` were just put somewhere by hand. The others follow them there if they
 *   can; otherwise the movers end up as close as their mates allow.
 */
export function solveMates(
  bodyList: readonly SolverBody[],
  allMates: readonly SolverMate[],
  movers: readonly string[] = [],
  mode: "place" | "drag" = "place",
): SolveResult {
  const { bodies, mates, poses } = prepare(bodyList, allMates);
  const result: SolveResult = { transforms: new Map(), unsolved: [] };

  for (const group of groupMates(bodies, mates)) {
    const all = [...group.free];
    const moving = all.filter((id) => movers.includes(id));
    const size = sizeOf(bodies, group.mates);
    const first = mode === "drag" ? all.filter((id) => !moving.includes(id)) : moving;
    const attempts = first.length > 0 && first.length < all.length ? [first, all] : [all];

    let solved: ReadonlyMap<string, Pose> | null = null;
    for (const free of attempts) {
      const system = (motion?: "turn" | "shift") => new System(bodies, group.mates, free, size, motion);
      // A live drag must stay quick, and must never flip a component over.
      const anywhere = mode === "place";
      // Turn first, then shift: solving both at once would also swing a component about a
      // hinge it only needs to slide to. What is being dragged may swing; that's the point.
      if (mode === "place" || free !== all) {
        const turn = system("turn");
        const turned = turn.solve(poses) ?? (anywhere ? turn.solveFromAnywhere(poses) : null);
        solved = turned && system("shift").solve(turned);
      }
      solved ??= system().solve(poses);
      if (!solved && anywhere) solved = system().solveFromAnywhere(poses);
      if (solved) break;
    }

    if (!solved) {
      result.unsolved.push(...group.mates.map((mate) => mate.id));
      continue;
    }
    for (const id of all) {
      const pose = solved.get(id)!;
      if (pose !== poses.get(id)) result.transforms.set(id, transformOf(bodies.get(id)!, pose));
    }
  }
  return result;
}

/** The mates that don't hold with the components where they are now. */
export function brokenMates(bodyList: readonly SolverBody[], allMates: readonly SolverMate[]): string[] {
  const { bodies, mates, poses } = prepare(bodyList, allMates);
  return mates
    .filter((mate) => {
      const system = new System(bodies, [mate], [], sizeOf(bodies, [mate]));
      return system.residuals(poses).some((value) => Math.abs(value) > MATE_TOLERANCE * 100);
    })
    .map((mate) => mate.id);
}

/**
 * How many ways each component can still move: 0 is fully held, 6 is loose. Counted from the
 * motions that keep every mate satisfied, so mates that repeat each other are not counted
 * twice, and a component carried along by another still counts as free.
 */
export function remainingFreedom(
  bodyList: readonly SolverBody[],
  allMates: readonly SolverMate[],
): Map<string, number> {
  const { bodies, mates, poses } = prepare(bodyList, allMates);
  const freedom = new Map(bodyList.map((body) => [body.id, body.fixed ? 0 : 6]));

  for (const group of groupMates(bodies, mates)) {
    const free = [...group.free];
    if (free.length === 0) continue;
    const system = new System(bodies, group.mates, free, sizeOf(bodies, group.mates));
    const motions = nullSpace(system.jacobian(poses), free.length * 6);
    free.forEach((id, index) => {
      const own = motions.map((motion) => motion.slice(index * 6, index * 6 + 6));
      freedom.set(id, reduce(own, 6).length);
    });
  }
  return freedom;
}

/** Reduces rows in place to reduced echelon form; returns the pivot columns. */
function reduce(rows: Float64Array[], columns: number): number[] {
  const pivots: number[] = [];
  const used = new Set<number>();
  for (let rank = 0; rank < rows.length; rank += 1) {
    // Full pivoting: the largest entry left, so a nearly dependent row is judged last.
    let best = RANK_TOLERANCE;
    let bestRow = -1;
    let bestColumn = -1;
    for (let r = rank; r < rows.length; r += 1) {
      for (let c = 0; c < columns; c += 1) {
        if (!used.has(c) && Math.abs(rows[r]![c]!) > best) {
          best = Math.abs(rows[r]![c]!);
          bestRow = r;
          bestColumn = c;
        }
      }
    }
    if (bestRow === -1) break;
    [rows[rank], rows[bestRow]] = [rows[bestRow]!, rows[rank]!];
    const pivotRow = rows[rank]!;
    const pivot = pivotRow[bestColumn]!;
    for (let c = 0; c < columns; c += 1) pivotRow[c]! /= pivot;
    rows.forEach((row, r) => {
      const factor = row[bestColumn]!;
      if (r === rank || factor === 0) return;
      for (let c = 0; c < columns; c += 1) row[c]! -= factor * pivotRow[c]!;
    });
    pivots.push(bestColumn);
    used.add(bestColumn);
  }
  return pivots;
}

function nullSpace(rows: Float64Array[], columns: number): Float64Array[] {
  const pivots = reduce(rows, columns);
  const basis: Float64Array[] = [];
  for (let column = 0; column < columns; column += 1) {
    if (pivots.includes(column)) continue;
    const motion = new Float64Array(columns);
    motion[column] = 1;
    pivots.forEach((pivot, row) => (motion[pivot] = -rows[row]![column]!));
    basis.push(motion);
  }
  return basis;
}
