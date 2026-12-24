import type { CharRanges } from "./char-ranges";
import { rangesIntersect } from "./char-ranges";
import type { Fragment, Nfa } from "./nfa";

// ---------------------------------------------------------------------------
// Ambiguity analysis
// ---------------------------------------------------------------------------

/** Paths allowed for one input before the pattern is rejected (`(a|a){10}` = 2^10). */
export const MAX_FINITE_AMBIGUITY = 1024;

export const MAX_AMBIGUITY_BITS: number = Math.log2(MAX_FINITE_AMBIGUITY);

/** Search budget (pair automaton states) before giving up and rejecting. */
const MAX_PRODUCT_STATES = 200_000;

/**
 * Work budget (counted inner-loop steps, deterministic) for one pattern. The
 * analysis of a pattern that needs more is abandoned and the pattern rejected.
 */
const MAX_ANALYSIS_STEPS = 1_000_000;

class BudgetExceeded extends Error {}

let stepsLeft = MAX_ANALYSIS_STEPS;

/** Starts a fresh analysis budget; called once per pattern. */
export function resetBudget(): void {
  stepsLeft = MAX_ANALYSIS_STEPS;
}

function spend(steps: number): void {
  stepsLeft -= steps;
  if (stepsLeft < 0) throw new BudgetExceeded();
}

export interface Automaton {
  n: number; // positions; state n is the start state
  sets: CharRanges[];
  trans: number[][];
  /** `mult[p][i]`: number of parallel edges p -> trans[p][i]. */
  mult: number[][];
  /** Accepting positions (`last` of the root fragment). */
  finals: Set<number>;
}

export function toAutomaton(nfa: Nfa, root: Fragment): Automaton {
  const n = nfa.sets.length;
  const trans = nfa.follow.map((m) => Array.from(m.keys()));
  const mult = nfa.follow.map((m) => Array.from(m.values()));
  const start = new Map<number, number>();
  for (const p of root.first) start.set(p, (start.get(p) ?? 0) + 1);
  trans.push(Array.from(start.keys()));
  mult.push(Array.from(start.values()));
  return { n, sets: nfa.sets, trans, mult, finals: new Set(root.last) };
}

function inRanges(set: CharRanges, code: number): boolean {
  for (const [lo, hi] of set) {
    if (code < lo) return false;
    if (code <= hi) return true;
  }
  return false;
}

/** Iterative Tarjan; returns component ids (components numbered sinks first). */
function stronglyConnected(count: number, edges: (v: number) => readonly number[]): Int32Array {
  const index = new Int32Array(count).fill(-1);
  const low = new Int32Array(count);
  const comp = new Int32Array(count).fill(-1);
  const onStack = new Uint8Array(count);
  const stack: number[] = [];
  let next = 0;
  let compCount = 0;
  for (let root = 0; root < count; root += 1) {
    if (index[root] !== -1) continue;
    const work: Array<[number, number]> = [[root, 0]];
    index[root] = low[root] = next++;
    stack.push(root);
    onStack[root] = 1;
    while (work.length > 0) {
      const top = work[work.length - 1]!;
      const [v, ei] = top;
      const out = edges(v);
      if (ei < out.length) {
        top[1] = ei + 1;
        const w = out[ei]!;
        if (index[w] === -1) {
          index[w] = low[w] = next++;
          stack.push(w);
          onStack[w] = 1;
          work.push([w, 0]);
        } else if (onStack[w]) {
          low[v] = Math.min(low[v]!, index[w]!);
        }
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1]![0];
        low[parent] = Math.min(low[parent]!, low[v]!);
      }
      if (low[v] === index[v]) {
        let w: number;
        do {
          w = stack.pop()!;
          onStack[w] = 0;
          comp[w] = compCount;
        } while (w !== v);
        compCount += 1;
      }
    }
  }
  return comp;
}

/**
 * Exponential ambiguity, and the finite ambiguity along the worst chain of
 * diverge-and-merge diamonds in the pair automaton, in bits: each diamond
 * counts log2 of the number of overlapping branches it fans out to, so
 * `(a|a|a|a){5}` scores 5 * 2 bits.
 */
export function pairAnalysis(
  a: Automaton,
  overlaps: (p: number, q: number) => boolean,
  intersect: (p: number, q: number) => CharRanges
): {
  exponential: boolean;
  bits: number;
  pairReach?: (p: number, q: number, r: number, t: number) => boolean;
} {
  const width = a.n + 1;
  const ids = new Map<number, number>();
  const nodes: number[] = [];
  const edges: number[][] = [];
  const weights: number[][] = [];
  const idOf = (key: number): number => {
    let id = ids.get(key);
    if (id === undefined) {
      id = nodes.length;
      if (id >= MAX_PRODUCT_STATES) throw new BudgetExceeded();
      ids.set(key, id);
      nodes.push(key);
      edges.push([]);
      weights.push([]);
    }
    return id;
  };
  /** Most successors of `p` (with parallel edges) that one character in `chars` can enter. */
  const fanOut = (p: number, chars: CharRanges): number => {
    const ts = a.trans[p]!;
    const ms = a.mult[p]!;
    const cand: number[] = [];
    spend(ts.length + 1);
    for (let i = 0; i < ts.length; i += 1)
      if (rangesIntersect(a.sets[ts[i]!]!, chars)) cand.push(i);
    const points = new Set<number>();
    for (const [lo] of chars) points.add(lo);
    for (const i of cand) {
      for (const [lo, hi] of a.sets[ts[i]!]!) {
        points.add(lo);
        points.add(hi + 1);
      }
    }
    spend(points.size * cand.length);
    let best = 0;
    for (const code of points) {
      if (!inRanges(chars, code)) continue;
      let sum = 0;
      for (const i of cand) if (inRanges(a.sets[ts[i]!]!, code)) sum += ms[i]!;
      best = Math.max(best, sum);
    }
    return Math.max(best, 2);
  };
  // Keys >= width * width are synthetic off-diagonal nodes: two runs that take
  // different parallel edges between the same two states.
  const splitBase = width * width;
  idOf(a.n * width + a.n);
  for (let id = 0; id < nodes.length; id += 1) {
    const key = nodes[id]!;
    if (key >= splitBase) continue;
    const p = Math.floor(key / width);
    const q = key % width;
    const out = edges[id]!;
    const outW = weights[id]!;
    const tp = a.trans[p]!;
    const tq = a.trans[q]!;
    spend(tp.length * tq.length + 1);
    for (let i = 0; i < tp.length; i += 1) {
      const p2 = tp[i]!;
      for (let j = 0; j < tq.length; j += 1) {
        const q2 = tq[j]!;
        // Unordered pairs suffice: (p2,q2) and (q2,p2) are symmetric.
        if (p2 > q2 && p === q) continue;
        if (!overlaps(p2, q2)) continue;
        const target = idOf(p2 * width + q2);
        if (p === q && p2 === q2 && a.mult[p]![i]! > 1) {
          const split = idOf(splitBase + p * width + p2);
          edges[split]!.push(target);
          weights[split]!.push(0);
          out.push(split);
          outW.push(Math.log2(fanOut(p, a.sets[p2]!)));
        }
        out.push(target);
        outW.push(p === q && p2 !== q2 ? Math.log2(fanOut(p, intersect(p2, q2))) : 0);
      }
    }
  }
  const comp = stronglyConnected(nodes.length, (v) => edges[v]!);
  const isDiag = (id: number) => {
    const key = nodes[id]!;
    return key < splitBase && Math.floor(key / width) === key % width;
  };
  const compCount = comp.reduce((m, c) => Math.max(m, c + 1), 0);
  const hasDiag = new Uint8Array(compCount);
  const hasOff = new Uint8Array(compCount);
  for (let id = 0; id < nodes.length; id += 1) {
    if (isDiag(id)) hasDiag[comp[id]!] = 1;
    else hasOff[comp[id]!] = 1;
  }
  for (let c = 0; c < compCount; c += 1) {
    // Only an off-diagonal pair in a cycle through a diagonal pair is exponential;
    // a component of a single diagonal pair is just a loop.
    if (hasDiag[c] && hasOff[c]) return { exponential: true, bits: Infinity };
  }
  // Heaviest chain of diamonds. `settled[c]`: from a diagonal component, the
  // weight of completed diamonds ahead; `pending[c]`: from an off-diagonal
  // component, `settled` after the next merge (-Infinity if the runs never
  // merge: then they are not ambiguous). Components are numbered sinks first.
  const settled = new Float64Array(compCount);
  const pending = new Float64Array(compCount).fill(-Infinity);
  const members: number[][] = Array.from({ length: compCount }, () => []);
  for (let id = 0; id < nodes.length; id += 1) members[comp[id]!]!.push(id);
  for (let c = 0; c < compCount; c += 1) {
    const diag = hasDiag[c] === 1;
    let value = diag ? 0 : -Infinity;
    for (const id of members[c]!) {
      const out = edges[id]!;
      spend(out.length + 1);
      for (let k = 0; k < out.length; k += 1) {
        const to = out[k]!;
        const tc = comp[to]!;
        if (tc === c) continue;
        const toDiag = hasDiag[tc] === 1;
        let candidate: number;
        if (diag) candidate = toDiag ? settled[tc]! : weights[id]![k]! + pending[tc]!;
        else candidate = toDiag ? settled[tc]! : pending[tc]!;
        if (candidate > value) value = candidate;
      }
    }
    if (diag) settled[c] = value;
    else pending[c] = value;
  }
  // Reachability between (unordered) pairs, for `polynomialDegree`'s prefilter.
  const reachable = new Map<number, Uint8Array>();
  const lookup = (x: number, y: number): number | undefined =>
    ids.get(Math.min(x, y) * width + Math.max(x, y)) ??
    ids.get(Math.max(x, y) * width + Math.min(x, y));
  const pairReach = (p: number, q: number, r: number, t: number): boolean => {
    const from = lookup(p, q);
    const to = lookup(r, t);
    if (from === undefined || to === undefined) return false;
    let seen = reachable.get(from);
    if (!seen) {
      seen = new Uint8Array(nodes.length);
      const stack = [from];
      seen[from] = 1;
      while (stack.length > 0) {
        const v = stack.pop()!;
        const out = edges[v]!;
        spend(out.length + 1);
        for (const w of out) {
          if (seen[w]) continue;
          seen[w] = 1;
          stack.push(w);
        }
      }
      reachable.set(from, seen);
    }
    return seen[to] === 1;
  };
  return { exponential: false, bits: settled[comp[0]!]!, pairReach };
}

/** Positions on a cycle of the NFA. */
export function loopingStates(a: Automaton): { looping: number[]; comp: Int32Array } {
  const comp = stronglyConnected(a.n + 1, (v) => a.trans[v]!);
  const looping: number[] = [];
  for (let p = 0; p < a.n; p += 1) {
    const cyclic =
      a.trans[p]!.includes(p) || a.trans[p]!.some((q) => q !== p && comp[q] === comp[p]);
    if (cyclic) looping.push(p);
  }
  return { looping, comp };
}

/** Longest chain of loops p1 => p2 => ... (polynomial ambiguity degree). */
export function polynomialDegree(
  a: Automaton,
  overlaps3: (x: number, y: number, z: number) => boolean,
  looping: number[],
  comp: Int32Array,
  pairReach: (p: number, q: number, r: number, t: number) => boolean
): number {
  if (looping.length < 2) return 0;
  const width = a.n + 1;
  // p => q when one word v loops on p, leads from p to q, and loops on q.
  const reaches = (p: number, q: number): boolean => {
    const target = (p * width + q) * width + q;
    const seen = new Set<number>();
    const queue: number[] = [];
    const push = (x: number, y: number, z: number) => {
      const key = (x * width + y) * width + z;
      if (key === target) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      queue.push(key);
      return false;
    };
    const step = (x: number, y: number, z: number): boolean => {
      spend(a.trans[x]!.length * a.trans[y]!.length * a.trans[z]!.length + 1);
      for (const x2 of a.trans[x]!)
        for (const y2 of a.trans[y]!)
          for (const z2 of a.trans[z]!) {
            if (!overlaps3(x2, y2, z2)) continue;
            if (push(x2, y2, z2)) return true;
          }
      return false;
    };
    if (step(p, p, q)) return true;
    while (queue.length > 0) {
      const key = queue.pop()!;
      const z = key % width;
      const y = Math.floor(key / width) % width;
      const x = Math.floor(key / width / width);
      if (step(x, y, z)) return true;
    }
    return false;
  };
  const succ = new Map<number, number[]>();
  for (const p of looping) {
    const out: number[] = [];
    for (const q of looping) {
      // Loops in the same component are covered by the exponential check.
      if (q === p || comp[q] === comp[p]) continue;
      // Necessary: two runs on v go from (p,p) to (p,q), and from (p,q) to (q,q).
      if (!pairReach(p, p, p, q) || !pairReach(p, q, q, q)) continue;
      if (reaches(p, q)) out.push(q);
    }
    succ.set(p, out);
  }
  const memo = new Map<number, number>();
  const visiting = new Set<number>();
  const longest = (p: number): number => {
    const cached = memo.get(p);
    if (cached !== undefined) return cached;
    if (visiting.has(p)) return Infinity;
    visiting.add(p);
    let best = 0;
    for (const q of succ.get(p) ?? []) best = Math.max(best, 1 + longest(q));
    visiting.delete(p);
    memo.set(p, best);
    return best;
  };
  return looping.reduce((m, p) => Math.max(m, longest(p)), 0);
}
