import type { CharRanges } from "./char-ranges";
import type { RegexNode } from "./parser";

// ---------------------------------------------------------------------------
// Glushkov NFA
// ---------------------------------------------------------------------------

/** Position budget for unrolling bounded repeats; larger repeats become `*` / `+`. */
const MAX_POSITIONS = 600;

export interface Fragment {
  first: number[];
  last: number[];
  nullable: boolean;
}

export class Nfa {
  readonly sets: CharRanges[] = [];
  /**
   * Successor -> number of distinct ways (edges) to get there. `(a*)*` links
   * `a -> a` twice (inner and outer loop): a backtracking engine tries both.
   */
  readonly follow: Array<Map<number, number>> = [];
  /** First positions of every alternative and repeat body (first copy only), see `simulatePaths`. */
  readonly entries: number[][] = [];
  private readonly entered = new Set<RegexNode>();

  /** Records where `node` starts; copies of an unrolled repeat behave alike, so once is enough. */
  enter(node: RegexNode, first: number[]): void {
    if (this.entered.has(node) || first.length === 0) return;
    this.entered.add(node);
    this.entries.push(first);
  }

  add(set: CharRanges): number {
    this.sets.push(set);
    this.follow.push(new Map());
    return this.sets.length - 1;
  }

  link(from: number[], to: number[]): void {
    for (const a of from) {
      const out = this.follow[a]!;
      for (const b of to) out.set(b, (out.get(b) ?? 0) + 1);
    }
  }
}

function nodeSize(node: RegexNode): number {
  switch (node.k) {
    case "set":
      return 1;
    case "eps":
    case "bol":
    case "look":
      return 0;
    case "seq":
      return node.items.reduce((sum, n) => sum + nodeSize(n), 0);
    case "alt":
      return node.alts.reduce((sum, n) => sum + nodeSize(n), 0);
    case "rep": {
      const count = node.max === Infinity ? Math.max(node.min, 1) : node.max;
      return Math.min(Number.MAX_SAFE_INTEGER, nodeSize(node.node) * count);
    }
  }
}

function concat(nfa: Nfa, a: Fragment, b: Fragment): Fragment {
  nfa.link(a.last, b.first);
  return {
    first: a.nullable ? [...a.first, ...b.first] : a.first,
    last: b.nullable ? [...a.last, ...b.last] : b.last,
    nullable: a.nullable && b.nullable
  };
}

const EMPTY_FRAGMENT: Fragment = { first: [], last: [], nullable: true };

export function build(nfa: Nfa, node: RegexNode): Fragment {
  switch (node.k) {
    case "set":
      if (node.set.length === 0) return { first: [], last: [], nullable: false };
      {
        const p = nfa.add(node.set);
        return { first: [p], last: [p], nullable: false };
      }
    case "eps":
    case "bol":
    case "look":
      return EMPTY_FRAGMENT;
    case "seq":
      return node.items.reduce((acc, item) => concat(nfa, acc, build(nfa, item)), EMPTY_FRAGMENT);
    case "alt": {
      const parts = node.alts.map((alt) => build(nfa, alt));
      for (const [i, part] of parts.entries()) nfa.enter(node.alts[i]!, part.first);
      return {
        first: parts.flatMap((p) => p.first),
        last: parts.flatMap((p) => p.last),
        nullable: parts.some((p) => p.nullable)
      };
    }
    case "rep": {
      let { min, max } = node;
      if (max === 0) return EMPTY_FRAGMENT;
      const body = nodeSize(node.node);
      const unrolled = body * (max === Infinity ? Math.max(min, 1) : max);
      if (nfa.sets.length + unrolled > MAX_POSITIONS) {
        // Over-approximate `X{n,m}` by `X*` / `X+`: more paths, never fewer.
        min = Math.min(min, 1);
        max = Infinity;
      }
      let acc = EMPTY_FRAGMENT;
      const fixed = max === Infinity ? Math.max(min - 1, 0) : min;
      const buildBody = (): Fragment => {
        const copy = build(nfa, node.node);
        nfa.enter(node, copy.first);
        return copy;
      };
      for (let i = 0; i < fixed; i += 1) acc = concat(nfa, acc, buildBody());
      if (max === Infinity) {
        const loop = buildBody();
        nfa.link(loop.last, loop.first);
        const tail = min === 0 ? { ...loop, nullable: true } : loop;
        return concat(nfa, acc, tail);
      }
      // `X{0,k}` as nested optionals `(X(X(X)?)?)?`, which is how a backtracking
      // engine counts repeats (no extra ambiguity from the encoding itself).
      const optional = (depth: number): Fragment => {
        if (depth === 0) return EMPTY_FRAGMENT;
        const head = buildBody();
        const rest = concat(nfa, head, optional(depth - 1));
        return { ...rest, nullable: true };
      };
      return concat(nfa, acc, optional(max - min));
    }
  }
}
