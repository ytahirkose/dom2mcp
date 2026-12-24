import type { Automaton } from "./ambiguity";
import { MAX_FINITE_AMBIGUITY } from "./ambiguity";
import { MAX_CODE_POINT } from "./char-ranges";

/** Steps for all simulations of one pattern (deterministic; a few ms). */
const MAX_SIMULATION_STEPS = 3_000_000;

export interface PathCost {
  /** Live paths exceeded `MAX_FINITE_AMBIGUITY * step^degree` for some input. */
  exceeded: boolean;
  /** Most live paths after `step` characters, relative to the growth `degree` predicts. */
  peak: number;
  /** Paths summed over all steps: the work of one start position when nothing loops. */
  total: number;
}

/**
 * Follows the NFA character by character, always choosing the character that keeps the
 * most paths alive, and counts those paths: a backtracking engine walks each of them.
 * This gives the constant factor that the ambiguity degree leaves out
 * (`\w*\w{0,200}$` has 200 live paths per position), and backs up `pairAnalysis` for
 * wide alternations.
 *
 * One such input can miss an expensive branch next to a cheaper-looking one, so the
 * simulation also starts at every alternative and repeat body (`entries`).
 */
export function simulatePaths(
  a: Automaton,
  entries: readonly number[][],
  degree: number
): PathCost {
  const bounds = new Set<number>([0]);
  for (const set of new Set(a.sets)) {
    for (const [lo, hi] of set) {
      bounds.add(lo);
      if (hi < MAX_CODE_POINT) bounds.add(hi + 1);
    }
  }
  const reps = Array.from(bounds).sort((x, y) => x - y);
  const indexOf = new Map(reps.map((code, i) => [code, i]));
  // Each character set as half-open ranges of representative indices.
  const spansOf = new Map(
    Array.from(new Set(a.sets), (set) => [
      set,
      set.map(
        ([lo, hi]) => [indexOf.get(lo)!, indexOf.get(hi + 1) ?? reps.length] as [number, number]
      )
    ])
  );
  const spans = a.sets.map((set) => spansOf.get(set)!);
  // States without a way on: reaching one costs a step, but it is not a path to follow.
  const deadEnd = a.trans.map((ts) => ts.length === 0);

  let stepsLeft = MAX_SIMULATION_STEPS;
  const result: PathCost = { exceeded: false, peak: 1, total: 1 };

  const run = (start: ReadonlyMap<number, number>): void => {
    let incoming = start;
    let total = 0;
    for (let step = 1; step <= a.n + 1 && incoming.size > 0; step += 1) {
      const diff = new Float64Array(reps.length + 1);
      stepsLeft -= reps.length;
      for (const [t, count] of incoming) {
        stepsLeft -= spans[t]!.length;
        for (const [from, to] of spans[t]!) {
          diff[from]! += count;
          diff[to]! -= count;
        }
      }
      let best = -1;
      let bestSum = 0;
      let running = 0;
      for (let r = 0; r < reps.length; r += 1) {
        running += diff[r]!;
        if (running > bestSum) {
          bestSum = running;
          best = r;
        }
      }
      if (best < 0 || stepsLeft < 0) break;
      const scale = step ** degree;
      if (bestSum > MAX_FINITE_AMBIGUITY * scale) result.exceeded = true;
      const next = new Map<number, number>();
      let live = 0;
      for (const [t, count] of incoming) {
        if (deadEnd[t] || !spans[t]!.some(([from, to]) => best >= from && best < to)) continue;
        live += count;
        const ts = a.trans[t]!;
        stepsLeft -= ts.length;
        for (const [i, to] of ts.entries()) {
          next.set(to, (next.get(to) ?? 0) + count * a.mult[t]![i]!);
        }
      }
      total += live;
      // `step + 1`: n loops in a row already have n paths after one character
      result.peak = Math.max(result.peak, live / (step + 1) ** degree);
      incoming = next;
    }
    result.total = Math.max(result.total, total);
  };

  run(new Map(a.trans[a.n]!.map((t, i) => [t, a.mult[a.n]![i]!])));
  for (const entry of entries) {
    if (result.exceeded || stepsLeft < 0) break;
    run(new Map(entry.map((t) => [t, 1])));
  }
  return result;
}
