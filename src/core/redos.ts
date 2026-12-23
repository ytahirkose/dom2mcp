/**
 * ReDoS guard for JSON Schema `pattern`s that `validateArgs` runs against
 * agent-controlled input on the page's main thread.
 *
 * The pattern is parsed into a regular expression tree and turned into a
 * Glushkov NFA (one state per character position; bounded quantifiers are
 * unrolled). Catastrophic backtracking needs the same input to be matched along
 * many different NFA paths, so the guard measures the NFA's ambiguity:
 *
 * 1. Exponential (infinite) ambiguity: some state can reach itself along two
 *    different paths on the same word (`(a|a)*`, `(a+)+`). Exact for the regular
 *    part, found as a strongly connected component of the pair automaton that
 *    holds both a diagonal and an off-diagonal pair.
 * 2. Large finite ambiguity from unrolled bounded repeats and sequences
 *    (`(a|a){10}(a|a){10}`, `a{0,3}a{0,3}...`, `(a{1,10}){1,10}`): the longest
 *    chain of diverge-and-merge diamonds in the pair automaton (each doubles the
 *    number of paths), plus a greedy simulation that counts the live paths for
 *    the worst next character (catches wide alternations such as `(a|a|a|a){9}`).
 * 3. Polynomial ambiguity degree (`a*a*a*a*b` is O(n^5)): the longest chain of
 *    loops `p1 => p2 => ...` where one word can loop on `pi`, move to `pi+1` and
 *    loop there, plus one when the pattern is not anchored with `^` (the engine
 *    retries from every position). Up to O(n^2) is accepted; higher degrees run
 *    only on strings short enough (`patternRisk(pattern, length)`).
 *
 * Unrolled bodies that end in a delimiter outside their character set, such as
 * `(\d+\.){3}\d+`, are unambiguous and accepted. Constructs that are not regular
 * are over-approximated: lookarounds are analysed as separate patterns,
 * backreferences as "any text", `\p{...}` as any character, `(?i:...)` as
 * case-insensitive for every letter. Anything the analysis cannot finish within
 * its budget is rejected.
 *
 * Not a proof of safety: the exponential check is exact only for the regular
 * part of a pattern, the finite-ambiguity check is a lower-bound estimate (the
 * greedy simulation can miss a worse input), backtracking engines are modelled
 * approximately, and quadratic patterns are accepted for any length. See
 * SECURITY.md.
 */

/** Inclusive code-point ranges, sorted and non-overlapping. */
export type CharRanges = Array<[number, number]>;

const MAX_CODE_POINT = 0x10ffff;
const ALL: CharRanges = [[0, MAX_CODE_POINT]];
const DIGIT_RANGES: CharRanges = [[0x30, 0x39]];
const WORD_RANGES: CharRanges = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a]
];
const SPACE_RANGES: CharRanges = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
];
const LINE_TERMINATOR_RANGES: CharRanges = [
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x2028, 0x2029]
];
/** Letters and everything non-ASCII: what case-insensitive matching may fold. */
const FOLDABLE_RANGES: CharRanges = [
  [0x41, 0x5a],
  [0x61, 0x7a],
  [0x80, MAX_CODE_POINT]
];

export function normalizeRanges(ranges: CharRanges): CharRanges {
  const sorted = ranges.map((r) => [r[0], r[1]] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: CharRanges = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) {
      if (r[1] > last[1]) last[1] = r[1];
    } else {
      out.push(r);
    }
  }
  return out;
}

export function complementRanges(ranges: CharRanges): CharRanges {
  const out: CharRanges = [];
  let next = 0;
  for (const [lo, hi] of normalizeRanges(ranges)) {
    if (lo > next) out.push([next, lo - 1]);
    next = Math.max(next, hi + 1);
  }
  if (next <= MAX_CODE_POINT) out.push([next, MAX_CODE_POINT]);
  return out;
}

export function rangesIntersect(a: CharRanges, b: CharRanges): boolean {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const [alo, ahi] = a[i]!;
    const [blo, bhi] = b[j]!;
    if (alo <= bhi && blo <= ahi) return true;
    if (ahi < bhi) i += 1;
    else j += 1;
  }
  return false;
}

function intersectRanges(a: CharRanges, b: CharRanges): CharRanges {
  const out: CharRanges = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const [alo, ahi] = a[i]!;
    const [blo, bhi] = b[j]!;
    const lo = Math.max(alo, blo);
    const hi = Math.min(ahi, bhi);
    if (lo <= hi) out.push([lo, hi]);
    if (ahi < bhi) i += 1;
    else j += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

type RegexNode =
  | { k: "set"; set: CharRanges }
  | { k: "seq"; items: RegexNode[] }
  | { k: "alt"; alts: RegexNode[] }
  | { k: "rep"; node: RegexNode; min: number; max: number }
  | { k: "eps" }
  /** `^`: matches like `eps`, but marks the pattern as anchored at the start. */
  | { k: "bol" };

const EPS: RegexNode = { k: "eps" };
/** Backreferences and other non-regular text: "any text" (`[\s\S]*`). */
const ANY_TEXT: RegexNode = { k: "rep", node: { k: "set", set: ALL }, min: 0, max: Infinity };
/** Repeat counts above this are treated as unbounded. */
const LARGE_COUNT = 100_000;
const QUANTIFIER_RE = /\{(\d+)(?:,(\d*))?\}/y;

class PatternParser {
  private i = 0;
  private icase = false;
  /** Lookaround bodies, analysed as separate patterns. */
  readonly lookarounds: RegexNode[] = [];

  constructor(
    private readonly src: string,
    private readonly unicode: boolean
  ) {}

  parse(): RegexNode {
    const node = this.parseAlt();
    if (this.i < this.src.length) throw new Error("unbalanced )");
    return node;
  }

  private parseAlt(): RegexNode {
    const alts = [this.parseSeq()];
    while (this.src[this.i] === "|") {
      this.i += 1;
      alts.push(this.parseSeq());
    }
    return alts.length === 1 ? alts[0]! : { k: "alt", alts };
  }

  private parseSeq(): RegexNode {
    const items: RegexNode[] = [];
    while (this.i < this.src.length && this.src[this.i] !== "|" && this.src[this.i] !== ")") {
      let atom = this.parseAtom();
      const q = this.readQuantifier();
      if (q) {
        atom =
          atom.k === "eps" || atom.k === "bol"
            ? EPS
            : { k: "rep", node: atom, min: q.min, max: q.max };
      }
      items.push(atom);
    }
    return items.length === 1 ? items[0]! : { k: "seq", items };
  }

  /** Quantifier at the cursor (`*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}`, lazy `?`). */
  private readQuantifier(): { min: number; max: number } | null {
    const ch = this.src[this.i];
    let q: { min: number; max: number } | null = null;
    if (ch === "*") {
      q = { min: 0, max: Infinity };
      this.i += 1;
    } else if (ch === "+") {
      q = { min: 1, max: Infinity };
      this.i += 1;
    } else if (ch === "?") {
      q = { min: 0, max: 1 };
      this.i += 1;
    } else if (ch === "{") {
      // Parsed in place: no length cap, leading zeros allowed (`{0002,}`).
      QUANTIFIER_RE.lastIndex = this.i;
      const m = QUANTIFIER_RE.exec(this.src);
      if (m) {
        const count = (digits: string) => {
          const n = Number(digits);
          return n > LARGE_COUNT ? Infinity : n;
        };
        const min = count(m[1]!);
        const max = m[2] === undefined ? min : m[2] === "" ? Infinity : count(m[2]);
        q = { min: Math.min(min, LARGE_COUNT), max };
        this.i += m[0].length;
      }
    }
    if (q && this.src[this.i] === "?") this.i += 1; // lazy: same work on failure
    return q;
  }

  private literal(code: number): RegexNode {
    return this.setNode([[code, code]]);
  }

  private setNode(set: CharRanges): RegexNode {
    if (this.icase && rangesIntersect(set, FOLDABLE_RANGES)) {
      return { k: "set", set: normalizeRanges([...set, ...FOLDABLE_RANGES]) };
    }
    return { k: "set", set };
  }

  private readCodePoint(): number {
    const code = this.unicode ? this.src.codePointAt(this.i)! : this.src.charCodeAt(this.i);
    this.i += code > 0xffff ? 2 : 1;
    return code;
  }

  private parseAtom(): RegexNode {
    const ch = this.src[this.i]!;
    if (ch === "^" || ch === "$") {
      this.i += 1;
      return ch === "^" ? { k: "bol" } : EPS;
    }
    if (ch === "(") return this.parseGroup();
    if (ch === "[") return this.setNode(this.parseClass());
    if (ch === ".") {
      this.i += 1;
      return { k: "set", set: complementRanges(LINE_TERMINATOR_RANGES) };
    }
    if (ch === "\\") return this.parseEscape();
    return this.literal(this.readCodePoint());
  }

  private parseGroup(): RegexNode {
    this.i += 1; // (
    const rest = this.src.slice(this.i, this.i + 3);
    let look = false;
    const savedIcase = this.icase;
    if (rest.startsWith("?:")) {
      this.i += 2;
    } else if (rest.startsWith("?=") || rest.startsWith("?!")) {
      this.i += 2;
      look = true;
    } else if (rest.startsWith("?<=") || rest.startsWith("?<!")) {
      this.i += 3;
      look = true;
    } else if (rest.startsWith("?<")) {
      const end = this.src.indexOf(">", this.i);
      if (end < 0) throw new Error("bad group name");
      this.i = end + 1;
    } else if (rest.startsWith("?")) {
      const m = /\?([a-z]*)(?:-([a-z]*))?:/y;
      m.lastIndex = this.i;
      const mod = m.exec(this.src);
      if (!mod) throw new Error("unknown group");
      if (mod[1]!.includes("i")) this.icase = true;
      else if (mod[2]?.includes("i")) this.icase = false;
      this.i += mod[0].length;
    }
    const body = this.parseAlt();
    if (this.src[this.i] !== ")") throw new Error("missing )");
    this.i += 1;
    this.icase = savedIcase;
    if (look) {
      this.lookarounds.push(body);
      return EPS;
    }
    return body;
  }

  /** Escape outside a class. */
  private parseEscape(): RegexNode {
    const next = this.src[this.i + 1];
    if (next === "b" || next === "B") {
      this.i += 2;
      return EPS;
    }
    if (next !== undefined && /[1-9]/.test(next)) {
      // Backreference (or a legacy octal escape): any text, conservatively.
      this.i += 2;
      while (/[0-9]/.test(this.src[this.i] ?? "")) this.i += 1;
      return ANY_TEXT;
    }
    if (next === "k" && this.src[this.i + 2] === "<") {
      const end = this.src.indexOf(">", this.i);
      if (end < 0) throw new Error("bad \\k");
      this.i = end + 1;
      return ANY_TEXT;
    }
    return this.setNode(this.readEscapeSet(false));
  }

  /** Reads `\x` at the cursor as a set of characters (inside or outside a class). */
  private readEscapeSet(inClass: boolean): CharRanges {
    this.i += 1; // backslash
    const next = this.src[this.i];
    if (next === undefined) throw new Error("trailing backslash");
    const single = (code: number): CharRanges => [[code, code]];
    switch (next) {
      case "d":
        this.i += 1;
        return DIGIT_RANGES;
      case "D":
        this.i += 1;
        return complementRanges(DIGIT_RANGES);
      case "w":
        this.i += 1;
        return WORD_RANGES;
      case "W":
        this.i += 1;
        return complementRanges(WORD_RANGES);
      case "s":
        this.i += 1;
        return SPACE_RANGES;
      case "S":
        this.i += 1;
        return complementRanges(SPACE_RANGES);
      case "f":
        this.i += 1;
        return single(0x0c);
      case "v":
        this.i += 1;
        return single(0x0b);
      case "t":
        this.i += 1;
        return single(0x09);
      case "n":
        this.i += 1;
        return single(0x0a);
      case "r":
        this.i += 1;
        return single(0x0d);
      case "b":
        this.i += 1;
        return inClass ? single(0x08) : ALL;
      case "x": {
        const hex = /^[0-9a-fA-F]{2}/.exec(this.src.slice(this.i + 1, this.i + 3));
        if (!hex) {
          this.i += 1;
          return single(0x78); // Annex B: identity escape
        }
        this.i += 3;
        return single(parseInt(hex[0], 16));
      }
      case "u": {
        if (this.unicode && this.src[this.i + 1] === "{") {
          const end = this.src.indexOf("}", this.i);
          const code = parseInt(this.src.slice(this.i + 2, end), 16);
          this.i = end + 1;
          return single(code);
        }
        const hex = /^[0-9a-fA-F]{4}/.exec(this.src.slice(this.i + 1, this.i + 5));
        if (!hex) {
          this.i += 1;
          return single(0x75);
        }
        this.i += 5;
        let code = parseInt(hex[0], 16);
        if (this.unicode && code >= 0xd800 && code <= 0xdbff) {
          const low = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(this.src.slice(this.i, this.i + 6));
          if (low) {
            code = 0x10000 + ((code - 0xd800) << 10) + (parseInt(low[1]!, 16) - 0xdc00);
            this.i += 6;
          }
        }
        return single(code);
      }
      case "c": {
        const letter = this.src[this.i + 1];
        if (letter !== undefined && /[A-Za-z]/.test(letter)) {
          this.i += 2;
          return single(letter.charCodeAt(0) % 32);
        }
        // Annex B oddities (`\c`, `[\c_]`): anything, conservatively.
        this.i += 1;
        return ALL;
      }
      case "p":
      case "P":
        if (this.unicode && this.src[this.i + 1] === "{") {
          this.i = this.src.indexOf("}", this.i) + 1;
          return ALL; // Unicode property: over-approximated
        }
        this.i += 1;
        return single(next.charCodeAt(0));
      case "0":
        this.i += 1;
        if (!this.unicode && /[0-7]/.test(this.src[this.i] ?? "")) {
          while (/[0-7]/.test(this.src[this.i] ?? "")) this.i += 1;
          return ALL; // legacy octal
        }
        return single(0);
      default: {
        if (/[1-9]/.test(next)) {
          // Only reachable inside a class (Annex B octal / identity escape).
          while (/[0-9]/.test(this.src[this.i] ?? "")) this.i += 1;
          return ALL;
        }
        return single(this.readCodePoint());
      }
    }
  }

  private parseClass(): CharRanges {
    this.i += 1; // [
    let negate = false;
    if (this.src[this.i] === "^") {
      negate = true;
      this.i += 1;
    }
    const ranges: CharRanges = [];
    const readItem = (): { set: CharRanges; single?: number } => {
      if (this.src[this.i] === "\\") {
        const set = this.readEscapeSet(true);
        const only = set.length === 1 && set[0]![0] === set[0]![1];
        return only ? { set, single: set[0]![0] } : { set };
      }
      const code = this.readCodePoint();
      return { set: [[code, code]], single: code };
    };
    // In JavaScript `[]` matches nothing and `[^]` matches everything.
    while (this.i < this.src.length && this.src[this.i] !== "]") {
      const first = readItem();
      if (
        this.src[this.i] === "-" &&
        this.i + 1 < this.src.length &&
        this.src[this.i + 1] !== "]"
      ) {
        this.i += 1;
        const second = readItem();
        if (first.single !== undefined && second.single !== undefined) {
          if (first.single > second.single) throw new Error("bad range");
          ranges.push([first.single, second.single]);
        } else {
          // Annex B: `[\d-z]` is the union of `\d`, `-` and `z`.
          ranges.push(...first.set, [0x2d, 0x2d], ...second.set);
        }
        continue;
      }
      ranges.push(...first.set);
    }
    if (this.src[this.i] !== "]") throw new Error("unterminated class");
    this.i += 1;
    const set = normalizeRanges(ranges);
    return negate ? complementRanges(set) : set;
  }
}

// ---------------------------------------------------------------------------
// Glushkov NFA
// ---------------------------------------------------------------------------

/** Position budget for unrolling bounded repeats; larger repeats become `*` / `+`. */
const MAX_POSITIONS = 600;

interface Fragment {
  first: number[];
  last: number[];
  nullable: boolean;
}

class Nfa {
  readonly sets: CharRanges[] = [];
  /**
   * Successor -> number of distinct ways (edges) to get there. `(a*)*` links
   * `a -> a` twice (inner and outer loop): a backtracking engine tries both.
   */
  readonly follow: Array<Map<number, number>> = [];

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

function build(nfa: Nfa, node: RegexNode): Fragment {
  switch (node.k) {
    case "set":
      if (node.set.length === 0) return { first: [], last: [], nullable: false };
      {
        const p = nfa.add(node.set);
        return { first: [p], last: [p], nullable: false };
      }
    case "eps":
    case "bol":
      return EMPTY_FRAGMENT;
    case "seq":
      return node.items.reduce((acc, item) => concat(nfa, acc, build(nfa, item)), EMPTY_FRAGMENT);
    case "alt": {
      const parts = node.alts.map((alt) => build(nfa, alt));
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
      for (let i = 0; i < fixed; i += 1) acc = concat(nfa, acc, build(nfa, node.node));
      if (max === Infinity) {
        const loop = build(nfa, node.node);
        nfa.link(loop.last, loop.first);
        const tail = min === 0 ? { ...loop, nullable: true } : loop;
        return concat(nfa, acc, tail);
      }
      // `X{0,k}` as nested optionals `(X(X(X)?)?)?`, which is how a backtracking
      // engine counts repeats (no extra ambiguity from the encoding itself).
      const optional = (depth: number): Fragment => {
        if (depth === 0) return EMPTY_FRAGMENT;
        const head = build(nfa, node.node);
        const rest = concat(nfa, head, optional(depth - 1));
        return { ...rest, nullable: true };
      };
      return concat(nfa, acc, optional(max - min));
    }
  }
}

// ---------------------------------------------------------------------------
// Ambiguity analysis
// ---------------------------------------------------------------------------

/** Paths allowed for one input before the pattern is rejected (`(a|a){10}` = 2^10). */
const MAX_FINITE_AMBIGUITY = 1024;
/**
 * Backtracking work of polynomial patterns grows like n^exponent for n input
 * characters. Exponent 2 (quadratic, e.g. `^\S+@\S+$` or an unanchored `\w+x`) is
 * always accepted; higher exponents only for strings short enough to keep
 * n^exponent below `MAX_POLYNOMIAL_WORK` (cubic: 215 characters).
 */
const MAX_FREE_EXPONENT = 2;
const MAX_POLYNOMIAL_WORK = 1e7;
/** Search budget (pair automaton states) before giving up and rejecting. */
const MAX_PRODUCT_STATES = 200_000;
/**
 * Work budget (inner-loop steps) for one pattern, roughly 30 ms. The analysis of
 * a pattern that needs more is abandoned and the pattern is rejected.
 */
const MAX_ANALYSIS_STEPS = 1_000_000;

class BudgetExceeded extends Error {}

let stepsLeft = MAX_ANALYSIS_STEPS;

function spend(steps: number): void {
  stepsLeft -= steps;
  if (stepsLeft < 0) throw new BudgetExceeded();
}

interface Automaton {
  n: number; // positions; state n is the start state
  sets: CharRanges[];
  trans: number[][];
  /** `mult[p][i]`: number of parallel edges p -> trans[p][i]. */
  mult: number[][];
}

function toAutomaton(nfa: Nfa, root: Fragment): Automaton {
  const n = nfa.sets.length;
  const trans = nfa.follow.map((m) => Array.from(m.keys()));
  const mult = nfa.follow.map((m) => Array.from(m.values()));
  const start = new Map<number, number>();
  for (const p of root.first) start.set(p, (start.get(p) ?? 0) + 1);
  trans.push(Array.from(start.keys()));
  mult.push(Array.from(start.values()));
  return { n, sets: nfa.sets, trans, mult };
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

/** Exponential ambiguity and the longest chain of diamonds in the pair automaton. */
function pairAnalysis(a: Automaton, overlaps: (p: number, q: number) => boolean): {
  exponential: boolean;
  diamonds: number;
} {
  const width = a.n + 1;
  const ids = new Map<number, number>();
  const nodes: number[] = [];
  const edges: number[][] = [];
  const idOf = (key: number): number => {
    let id = ids.get(key);
    if (id === undefined) {
      id = nodes.length;
      if (id >= MAX_PRODUCT_STATES) throw new BudgetExceeded();
      ids.set(key, id);
      nodes.push(key);
      edges.push([]);
    }
    return id;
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
          out.push(split);
        }
        out.push(target);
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
    if (hasDiag[c] && hasOff[c]) return { exponential: true, diamonds: Infinity };
  }
  // Longest path counting merges (off-diagonal -> diagonal). Components are
  // numbered sinks first, so successors are final when a component is visited.
  const best = new Float64Array(compCount);
  const members: number[][] = Array.from({ length: compCount }, () => []);
  for (let id = 0; id < nodes.length; id += 1) members[comp[id]!]!.push(id);
  for (let c = 0; c < compCount; c += 1) {
    let value = 0;
    for (const id of members[c]!) {
      for (const to of edges[id]!) {
        if (comp[to] === c) continue;
        const merge = !isDiag(id) && isDiag(to) ? 1 : 0;
        value = Math.max(value, merge + best[comp[to]!]!);
      }
    }
    best[c] = value;
  }
  return { exponential: false, diamonds: best[comp[0]!]! };
}

/**
 * Counts live NFA paths while feeding, at every step, the character that keeps
 * the most paths alive. Returns the total number of path steps (an estimate of
 * the backtracking work for one start position).
 */
function greedyPathWork(a: Automaton, steps: number): number {
  const states = a.n + 1;
  const bounds = new Set<number>([0]);
  for (const set of a.sets) {
    for (const [lo, hi] of set) {
      bounds.add(lo);
      if (hi < MAX_CODE_POINT) bounds.add(hi + 1);
    }
  }
  const reps = Array.from(bounds).sort((x, y) => x - y);
  spend(reps.length * a.n);
  const member = reps.map((code) =>
    a.sets.map((set) => set.some(([lo, hi]) => code >= lo && code <= hi))
  );
  let counts = new Float64Array(states);
  counts[a.n] = 1;
  let work = 0;
  for (let step = 0; step < steps; step += 1) {
    spend(states + reps.length * a.n);
    const incoming = new Float64Array(a.n);
    for (let s = 0; s < states; s += 1) {
      const c = counts[s]!;
      if (c === 0) continue;
      const ts = a.trans[s]!;
      const ms = a.mult[s]!;
      for (let i = 0; i < ts.length; i += 1) incoming[ts[i]!] = incoming[ts[i]!]! + c * ms[i]!;
    }
    let bestIdx = -1;
    let bestSum = 0;
    for (let r = 0; r < reps.length; r += 1) {
      const inSet = member[r]!;
      let sum = 0;
      for (let t = 0; t < a.n; t += 1) if (inSet[t]) sum += incoming[t]!;
      if (sum > bestSum) {
        bestSum = sum;
        bestIdx = r;
      }
    }
    if (bestIdx < 0) break;
    const next = new Float64Array(states);
    const inSet = member[bestIdx]!;
    for (let t = 0; t < a.n; t += 1) if (inSet[t]) next[t] = incoming[t]!;
    counts = next;
    work += bestSum;
    if (work > MAX_FINITE_AMBIGUITY * 64) break;
  }
  return work;
}

/** Longest chain of loops p1 => p2 => ... (polynomial ambiguity degree). */
function polynomialDegree(a: Automaton, overlaps3: (x: number, y: number, z: number) => boolean): number {
  const comp = stronglyConnected(a.n + 1, (v) => a.trans[v]!);
  const looping: number[] = [];
  for (let p = 0; p < a.n; p += 1) {
    const cyclic =
      a.trans[p]!.includes(p) || a.trans[p]!.some((q) => q !== p && comp[q] === comp[p]);
    if (cyclic) looping.push(p);
  }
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

interface PatternRisk {
  /** Exponential or large finite ambiguity: rejected whatever the input length. */
  exponential: boolean;
  /** Set when the pattern could not be parsed or analysed within budget. */
  unanalysable?: boolean;
  /** Polynomial work exponent (1 = linear). */
  exponent: number;
}

function analyseNode(node: RegexNode, unanchored: boolean): PatternRisk {
  const nfa = new Nfa();
  const root = build(nfa, node);
  const a = toAutomaton(nfa, root);
  if (a.n === 0) return { exponential: false, exponent: 1 };
  const width = a.n;
  const cache = new Int8Array(width * width);
  const overlaps = (p: number, q: number): boolean => {
    if (p === q) return true;
    const key = p * width + q;
    const hit = cache[key];
    if (hit !== 0) return hit === 1;
    const result = rangesIntersect(a.sets[p]!, a.sets[q]!);
    cache[key] = result ? 1 : -1;
    cache[q * width + p] = cache[key]!;
    return result;
  };
  const intersections = new Map<number, CharRanges>();
  const overlaps3 = (x: number, y: number, z: number): boolean => {
    if (!overlaps(x, y) || !overlaps(y, z) || !overlaps(x, z)) return false;
    if (x === y || y === z || x === z) return true;
    const key = Math.min(x, y) * width + Math.max(x, y);
    let xy = intersections.get(key);
    if (!xy) {
      xy = intersectRanges(a.sets[x]!, a.sets[y]!);
      intersections.set(key, xy);
    }
    return rangesIntersect(xy, a.sets[z]!);
  };

  const exponential = { exponential: true, exponent: Infinity };
  const pairs = pairAnalysis(a, overlaps);
  if (pairs.exponential) return exponential;
  if (Math.pow(2, pairs.diamonds) > MAX_FINITE_AMBIGUITY) return exponential;
  const loops = a.trans.some((out, p) => p < a.n && out.some((q) => q <= p));
  const degree = polynomialDegree(a, overlaps3);
  // Without `^` the engine retries from every start position: one more factor n
  // whenever the pattern can loop.
  const exponent = degree + 1 + (unanchored && loops ? 1 : 0);
  if (
    exponent <= MAX_FREE_EXPONENT &&
    pairs.diamonds > 0 &&
    greedyPathWork(a, Math.min(a.n + 1, 64)) > MAX_FINITE_AMBIGUITY * 64
  ) {
    return exponential;
  }
  return { exponential: false, exponent };
}

/** Whether every alternative of `node` starts with `^`. */
function isAnchored(node: RegexNode): boolean {
  switch (node.k) {
    case "bol":
      return true;
    case "seq":
      return node.items.length > 0 && isAnchored(node.items[0]!);
    case "alt":
      return node.alts.every(isAnchored);
    default:
      return false;
  }
}

/**
 * Analyses `pattern` as compiled by `compilePattern` (`u` flag when valid).
 * Patterns that cannot be parsed or analysed within budget count as exponential.
 */
function analysePattern(pattern: string): PatternRisk {
  const unicode = compilePattern(pattern)?.unicode ?? false;
  stepsLeft = MAX_ANALYSIS_STEPS;
  try {
    const parser = new PatternParser(pattern, unicode);
    const root = parser.parse();
    const unanchored = !isAnchored(root);
    let exponent = 1;
    for (const node of [root, ...parser.lookarounds]) {
      const risk = analyseNode(node, unanchored);
      if (risk.exponential) return risk;
      exponent = Math.max(exponent, risk.exponent);
    }
    return { exponential: false, exponent };
  } catch {
    return { exponential: true, unanalysable: true, exponent: Infinity };
  }
}

const verdicts = new Map<string, PatternRisk>();
const compiled = new Map<string, RegExp | null>();
const MAX_CACHE = 256;

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(key, value);
  return value;
}

/**
 * Why `pattern` must not run against an agent-supplied string of `length`
 * characters (any length when omitted), or `null` when it is safe to run.
 * Exponential patterns are refused for every length; polynomial patterns
 * above O(n^2) only for strings longer than their safe length. Verdicts are
 * cached per pattern.
 */
export function patternRisk(pattern: string, length?: number): string | null {
  let risk = verdicts.get(pattern);
  if (risk === undefined) risk = remember(verdicts, pattern, analysePattern(pattern));
  if (risk.unanalysable) return "too complex to analyse";
  if (risk.exponential) return "exponential backtracking: nested quantifier or overlapping alternatives";
  if (risk.exponent <= MAX_FREE_EXPONENT) return null;
  const safeLength = Math.floor(Math.pow(MAX_POLYNOMIAL_WORK, 1 / risk.exponent));
  if (typeof length === "number" && length <= safeLength) return null;
  return `polynomial backtracking (O(n^${risk.exponent})), so strings longer than ${safeLength} characters are refused`;
}

/**
 * Compiles a JSON Schema `pattern` with Unicode semantics (`u` flag), as JSON
 * Schema 2020-12 specifies. Patterns that are only valid without flags (Annex B
 * syntax such as `[\w-.]` or `\-` outside a class) keep the 1.6.0 behaviour.
 * Returns `null` for invalid patterns.
 */
export function compilePattern(pattern: string): RegExp | null {
  const hit = compiled.get(pattern);
  if (hit !== undefined) return hit;
  let re: RegExp | null;
  try {
    re = new RegExp(pattern, "u");
  } catch {
    try {
      re = new RegExp(pattern);
    } catch {
      re = null;
    }
  }
  return remember(compiled, pattern, re);
}
