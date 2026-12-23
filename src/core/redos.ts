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
 *    (`(a|a){10}(a|a){10}`, `a{0,3}a{0,3}...`, `(a|a|a|a|a|a|a|a){10}`): the
 *    heaviest chain of diverge-and-merge diamonds in the pair automaton, each
 *    weighted by log2 of its number of overlapping branches, plus a greedy
 *    simulation over the whole NFA that counts the live paths for the worst
 *    next character. Above 1024 paths the pattern is rejected.
 * 3. Polynomial work (`^a*a*a*b` is O(n^3)): the longest chain of loops
 *    `p1 => p2 => ...` where one word can loop on `pi`, move to `pi+1` and loop
 *    there, plus one when the pattern is not anchored with `^` and a run can
 *    loop and then fail (the engine retries from every position). Lookarounds
 *    are re-run wherever they are reached, so their cost is added to the work of
 *    the enclosing part when they sit in a repeat or after a variable-length
 *    part (`^(?:(?!.*a.*b).)*$` is O(n^3)). Every super-linear pattern runs only
 *    on strings up to a safe length (`patternRisk(pattern, length)`).
 *
 * Unrolled bodies that end in a delimiter outside their character set, such as
 * `(\d+\.){3}\d+`, are unambiguous and accepted. Constructs that are not regular
 * are over-approximated: backreferences as an optional copy of the group (or
 * "any text" when the group is still open), `\p{...}` as any character,
 * `(?i:...)` as case-insensitive for every letter (`(?s:...)` and `(?m:...)` are
 * followed exactly). Anything the analysis cannot
 * finish within its step budget is rejected.
 *
 * Not a proof of safety: the exponential check is exact only for the regular
 * part of a pattern, the finite-ambiguity score is an estimate (the diamond
 * chain follows one pair of runs, the greedy simulation one input), and
 * backtracking engines are modelled approximately; the length gates are the
 * defence in depth for what the analysis misjudges. See SECURITY.md.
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
  | { k: "bol" }
  /** A lookaround (matches like `eps`); its body is `PatternParser.lookarounds[id]`. */
  | { k: "look"; id: number };

const EPS: RegexNode = { k: "eps" };
/** Forward/self backreferences and other non-regular text: "any text" (`[\s\S]*`). */
const ANY_TEXT: RegexNode = { k: "rep", node: { k: "set", set: ALL }, min: 0, max: Infinity };
/** Repeat counts above this are treated as unbounded. */
const LARGE_COUNT = 100_000;
const QUANTIFIER_RE = /\{(\d+)(?:,(\d*))?\}/y;

class PatternParser {
  private i = 0;
  private icase = false;
  /** Inside `(?s:...)`: `.` also matches line terminators. */
  private dotAll = false;
  /** Inside `(?m:...)`: `^` matches after every line terminator, so it does not anchor. */
  private multiline = false;
  /** Lookaround bodies, analysed as separate patterns (`look` nodes point here). */
  readonly lookarounds: RegexNode[] = [];
  /** Set when the pattern has an assertion that can fail (`$`, `\b`, lookaround, inner `^`). */
  assertions = false;
  /** Capturing groups by number, set once the group is closed. */
  private readonly groups: Array<RegexNode | undefined> = [];
  private readonly groupNames = new Map<string, number>();
  private groupCount = 0;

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
          atom.k === "eps" || atom.k === "bol" || atom.k === "look"
            ? atom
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
      if (ch === "^" && !this.multiline) return { k: "bol" };
      this.assertions = true;
      return EPS;
    }
    if (ch === "(") return this.parseGroup();
    if (ch === "[") return this.setNode(this.parseClass());
    if (ch === ".") {
      this.i += 1;
      return { k: "set", set: this.dotAll ? ALL : complementRanges(LINE_TERMINATOR_RANGES) };
    }
    if (ch === "\\") return this.parseEscape();
    return this.literal(this.readCodePoint());
  }

  private parseGroup(): RegexNode {
    this.i += 1; // (
    const rest = this.src.slice(this.i, this.i + 3);
    let look = false;
    let group = 0;
    const savedIcase = this.icase;
    const savedDotAll = this.dotAll;
    const savedMultiline = this.multiline;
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
      group = ++this.groupCount;
      this.groupNames.set(this.src.slice(this.i + 2, end), group);
      this.i = end + 1;
    } else if (rest.startsWith("?")) {
      const m = /\?([a-z]*)(?:-([a-z]*))?:/y;
      m.lastIndex = this.i;
      const mod = m.exec(this.src);
      if (!mod) throw new Error("unknown group");
      // Modifiers (`(?ims-ims:...)`): `i` folds case, `s` lets `.` match line
      // terminators, `m` turns `^` into a line-start assertion.
      const on = mod[1]!;
      const off = mod[2] ?? "";
      if (on.includes("i")) this.icase = true;
      else if (off.includes("i")) this.icase = false;
      if (on.includes("s")) this.dotAll = true;
      else if (off.includes("s")) this.dotAll = false;
      if (on.includes("m")) this.multiline = true;
      else if (off.includes("m")) this.multiline = false;
      this.i += mod[0].length;
    } else {
      group = ++this.groupCount;
    }
    const body = this.parseAlt();
    if (this.src[this.i] !== ")") throw new Error("missing )");
    this.i += 1;
    this.icase = savedIcase;
    this.dotAll = savedDotAll;
    this.multiline = savedMultiline;
    if (look) {
      this.assertions = true;
      this.lookarounds.push(body);
      return { k: "look", id: this.lookarounds.length - 1 };
    }
    if (group > 0) this.groups[group] = body;
    return body;
  }

  /** Escape outside a class. */
  private parseEscape(): RegexNode {
    const next = this.src[this.i + 1];
    if (next === "b" || next === "B") {
      this.i += 2;
      this.assertions = true;
      return EPS;
    }
    if (next !== undefined && /[1-9]/.test(next)) {
      // Backreference (or a legacy octal escape).
      const start = this.i + 1;
      this.i += 2;
      while (/[0-9]/.test(this.src[this.i] ?? "")) this.i += 1;
      return this.backreference(Number(this.src.slice(start, this.i)));
    }
    if (next === "k" && this.src[this.i + 2] === "<") {
      const end = this.src.indexOf(">", this.i);
      if (end < 0) throw new Error("bad \\k");
      const name = this.src.slice(this.i + 3, end);
      this.i = end + 1;
      return this.backreference(this.groupNames.get(name) ?? 0);
    }
    return this.setNode(this.readEscapeSet(false));
  }

  /**
   * `\N` matches exactly the text group N captured, so it is modelled as an
   * optional copy of the group (`(group)?`: every text it can match, or nothing
   * when the group did not participate). References to a group that is not
   * closed yet (forward or from inside itself) and legacy octal escapes are "any
   * text".
   */
  private backreference(group: number): RegexNode {
    const body = this.groups[group];
    this.assertions = true;
    return body ? { k: "rep", node: body, min: 0, max: 1 } : ANY_TEXT;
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
    case "look":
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
const MAX_AMBIGUITY_BITS = Math.log2(MAX_FINITE_AMBIGUITY);
/**
 * Backtracking work allowed for one validation, in regex engine steps (V8 on a
 * desktop: roughly 1-5 ns each). Patterns with work O(n^e) for n input
 * characters run only on strings up to their safe length: 2^bits * n^2 <=
 * `MAX_QUADRATIC_WORK` for quadratic patterns with finite ambiguity 2^bits
 * (5,000 characters when unambiguous; measured 12-75 ms), and n^(e+1) <=
 * `MAX_POLYNOMIAL_WORK` above that (cubic: 100, quartic: 39), which leaves one
 * degree (a factor of n) of headroom if the exponent was underestimated.
 * Linear patterns run on any length.
 */
const MAX_QUADRATIC_WORK = 2.5e7;
const MAX_POLYNOMIAL_WORK = 1e8;
/** Search budget (pair automaton states) before giving up and rejecting. */
const MAX_PRODUCT_STATES = 200_000;
/**
 * Work budget (counted inner-loop steps, deterministic) for one pattern. The
 * analysis of a pattern that needs more is abandoned and the pattern rejected.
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
  /** Accepting positions (`last` of the root fragment). */
  finals: Set<number>;
}

function toAutomaton(nfa: Nfa, root: Fragment): Automaton {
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
function pairAnalysis(
  a: Automaton,
  overlaps: (p: number, q: number) => boolean,
  intersect: (p: number, q: number) => CharRanges
): { exponential: boolean; bits: number; pairReach?: (p: number, q: number, r: number, t: number) => boolean } {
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
    for (let i = 0; i < ts.length; i += 1) if (rangesIntersect(a.sets[ts[i]!]!, chars)) cand.push(i);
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
    ids.get(Math.min(x, y) * width + Math.max(x, y)) ?? ids.get(Math.max(x, y) * width + Math.min(x, y));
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

/**
 * Follows the NFA for `steps` characters, choosing at every step the character
 * that keeps the most paths alive, and reports whether the number of live paths
 * ever exceeds `MAX_FINITE_AMBIGUITY * step^degree` (polynomially ambiguous
 * patterns legitimately grow like step^degree). Backs up `pairAnalysis` for
 * wide alternations that the diamond chain underestimates.
 */
function greedyAmbiguityExceeded(a: Automaton, steps: number, degree: number): boolean {
  const states = a.n + 1;
  const bounds = new Set<number>([0]);
  for (const set of a.sets) {
    for (const [lo, hi] of set) {
      bounds.add(lo);
      if (hi < MAX_CODE_POINT) bounds.add(hi + 1);
    }
  }
  const reps = Array.from(bounds).sort((x, y) => x - y);
  const indexOf = (code: number): number => {
    let lo = 0;
    let hi = reps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (reps[mid]! < code) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Each state's character set as half-open ranges of representative indices.
  const spans = a.sets.map((set) => set.map(([lo, hi]) => [indexOf(lo), indexOf(hi + 1)] as const));
  spend(reps.length + a.n);
  let counts = new Float64Array(states);
  counts[a.n] = 1;
  for (let step = 1; step <= steps; step += 1) {
    const incoming = new Float64Array(a.n);
    const active: number[] = [];
    for (let s = 0; s < states; s += 1) {
      const c = counts[s]!;
      if (c === 0) continue;
      const ts = a.trans[s]!;
      const ms = a.mult[s]!;
      spend(ts.length + 1);
      for (let i = 0; i < ts.length; i += 1) {
        const t = ts[i]!;
        if (incoming[t] === 0) active.push(t);
        incoming[t] = incoming[t]! + c * ms[i]!;
      }
    }
    if (active.length === 0) return false;
    const diff = new Float64Array(reps.length + 1);
    for (const t of active) {
      spend(spans[t]!.length + 1);
      for (const [from, to] of spans[t]!) {
        diff[from] = diff[from]! + incoming[t]!;
        diff[to] = diff[to]! - incoming[t]!;
      }
    }
    spend(reps.length);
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
    if (best < 0) return false;
    if (bestSum > MAX_FINITE_AMBIGUITY * Math.pow(step, degree)) return true;
    const next = new Float64Array(states);
    for (const t of active) {
      if (spans[t]!.some(([from, to]) => best >= from && best < to)) next[t] = incoming[t]!;
    }
    counts = next;
  }
  return false;
}

/** Longest chain of loops p1 => p2 => ... (polynomial ambiguity degree). */
/** Positions on a cycle of the NFA. */
function loopingStates(a: Automaton): { looping: number[]; comp: Int32Array } {
  const comp = stronglyConnected(a.n + 1, (v) => a.trans[v]!);
  const looping: number[] = [];
  for (let p = 0; p < a.n; p += 1) {
    const cyclic =
      a.trans[p]!.includes(p) || a.trans[p]!.some((q) => q !== p && comp[q] === comp[p]);
    if (cyclic) looping.push(p);
  }
  return { looping, comp };
}

function polynomialDegree(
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

interface PatternRisk {
  /** Exponential or large finite ambiguity: rejected whatever the input length. */
  exponential: boolean;
  /** Set when the pattern could not be parsed or analysed within budget. */
  unanalysable?: boolean;
  /** Polynomial work exponent (1 = linear). */
  exponent: number;
  /** log2 of the finite ambiguity (constant factor of the work). */
  bits?: number;
}

interface BodyAnalysis {
  exponential: boolean;
  /** log2 of the finite ambiguity along the worst diamond chain. */
  bits: number;
  /** Polynomial ambiguity degree (0: finitely ambiguous). */
  degree: number;
  /** The NFA has a cycle (an unbounded repeat survived). */
  loops: boolean;
  /** Some cycle position is not accepting, so a run can loop and then fail. */
  loopCanFail: boolean;
}

/** Ambiguity of one regex body (the pattern itself or a lookaround body). */
function analyseNode(node: RegexNode): BodyAnalysis {
  const nfa = new Nfa();
  const root = build(nfa, node);
  const a = toAutomaton(nfa, root);
  const linear: BodyAnalysis = { exponential: false, bits: 0, degree: 0, loops: false, loopCanFail: false };
  if (a.n === 0) return linear;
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
  const intersect = (x: number, y: number): CharRanges => {
    const key = Math.min(x, y) * width + Math.max(x, y);
    let xy = intersections.get(key);
    if (!xy) {
      xy = x === y ? a.sets[x]! : intersectRanges(a.sets[x]!, a.sets[y]!);
      intersections.set(key, xy);
    }
    return xy;
  };
  const overlaps3 = (x: number, y: number, z: number): boolean => {
    if (!overlaps(x, y) || !overlaps(y, z) || !overlaps(x, z)) return false;
    if (x === y || y === z || x === z) return true;
    return rangesIntersect(intersect(x, y), a.sets[z]!);
  };

  const exponential: BodyAnalysis = { ...linear, exponential: true };
  const pairs = pairAnalysis(a, overlaps, intersect);
  if (pairs.exponential || pairs.bits > MAX_AMBIGUITY_BITS) return exponential;
  const { looping, comp } = loopingStates(a);
  const degree = polynomialDegree(a, overlaps3, looping, comp, pairs.pairReach!);
  if (pairs.bits > 0 && greedyAmbiguityExceeded(a, a.n + 1, degree)) return exponential;
  return {
    exponential: false,
    bits: pairs.bits,
    degree,
    loops: looping.length > 0,
    loopCanFail: looping.some((p) => !a.finals.has(p))
  };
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

function containsBol(node: RegexNode): boolean {
  switch (node.k) {
    case "bol":
      return true;
    case "seq":
      return node.items.some(containsBol);
    case "alt":
      return node.alts.some(containsBol);
    case "rep":
      return containsBol(node.node);
    default:
      return false;
  }
}

/** Whether `node` can match texts of different lengths (so what follows is reached repeatedly). */
function variableLength(node: RegexNode): boolean {
  switch (node.k) {
    case "seq":
      return node.items.some(variableLength);
    case "alt":
      return node.alts.some(variableLength) || new Set(node.alts.map(fixedLength)).size > 1;
    case "rep":
      return node.min !== node.max || variableLength(node.node);
    default:
      return false;
  }
}

function fixedLength(node: RegexNode): number {
  switch (node.k) {
    case "set":
      return 1;
    case "seq":
      return node.items.reduce((sum, n) => sum + fixedLength(n), 0);
    case "alt":
      return node.alts.length > 0 ? fixedLength(node.alts[0]!) : 0;
    case "rep":
      return node.min * fixedLength(node.node);
    default:
      return 0;
  }
}

/**
 * Lookarounds directly in `node` (not inside other lookarounds), with whether
 * each can be evaluated many times per run of `node`: inside a repeat, or
 * after a part of variable length.
 */
function lookaroundsIn(node: RegexNode, repeated: boolean, out: Array<{ id: number; repeated: boolean }>): void {
  switch (node.k) {
    case "look":
      out.push({ id: node.id, repeated });
      return;
    case "seq": {
      let after = repeated;
      for (const item of node.items) {
        lookaroundsIn(item, after, out);
        if (variableLength(item)) after = true;
      }
      return;
    }
    case "alt":
      for (const alt of node.alts) lookaroundsIn(alt, repeated, out);
      return;
    case "rep":
      lookaroundsIn(node.node, repeated || node.max > 1, out);
      return;
    default:
      return;
  }
}

/**
 * Analyses `pattern` as compiled by `compilePattern`. Patterns that cannot be
 * parsed or analysed within budget count as exponential.
 *
 * Work exponent: the pattern's own ambiguity degree + 1, plus 1 without `^`
 * when a run can loop and then fail (the engine retries from every start
 * position). A lookaround body is re-run wherever its context is reached: its
 * cost (degree + 1, or 0 without loops) is added to the work exponent of the
 * enclosing body when it sits in a repeat or after a variable-length part, and
 * to the number of times that body itself runs otherwise.
 */
function analysePattern(pattern: string, forceUnicode: boolean): PatternRisk {
  const unicode = forceUnicode || (compilePattern(pattern)?.unicode ?? false);
  stepsLeft = MAX_ANALYSIS_STEPS;
  try {
    const parser = new PatternParser(pattern, unicode);
    const root = parser.parse();
    const unanchored = !isAnchored(root);
    const assertions = parser.assertions || (unanchored && containsBol(root));
    const bodies = [root, ...parser.lookarounds];
    const info = bodies.map((body) => analyseNode(body));
    if (info.some((x) => x.exponential)) return { exponential: true, exponent: Infinity };
    // Body index: 0 = pattern, i + 1 = lookaround i.
    const parent = new Int32Array(bodies.length).fill(-1);
    const repeated = new Uint8Array(bodies.length);
    bodies.forEach((body, index) => {
      const found: Array<{ id: number; repeated: boolean }> = [];
      lookaroundsIn(body, false, found);
      for (const look of found) {
        parent[look.id + 1] = index;
        repeated[look.id + 1] = look.repeated ? 1 : 0;
      }
    });
    const runs = new Float64Array(bodies.length).fill(NaN);
    const work = new Float64Array(bodies.length).fill(NaN);
    const own = (index: number): number => {
      const x = info[index]!;
      if (index === 0) {
        const retries = unanchored && x.loops && (assertions || x.loopCanFail) ? 1 : 0;
        return x.degree + 1 + retries;
      }
      return x.loops ? x.degree + 1 : 0;
    };
    const workOf = (index: number): number => {
      if (!Number.isNaN(work[index]!)) return work[index]!;
      let r = 0;
      if (index > 0) {
        const up = parent[index]!;
        if (up < 0) throw new Error("orphan lookaround");
        if (repeated[index]) r = workOf(up);
        else r = runsOf(up) + (up === 0 && unanchored ? 1 : 0);
      }
      runs[index] = r;
      work[index] = r + own(index);
      return work[index]!;
    };
    const runsOf = (index: number): number => {
      workOf(index);
      return runs[index]!;
    };
    let exponent = 1;
    for (let index = 0; index < bodies.length; index += 1) exponent = Math.max(exponent, workOf(index));
    const bits = info.reduce((sum, x) => sum + x.bits, 0);
    return { exponential: false, exponent, bits };
  } catch {
    return { exponential: true, unanalysable: true, exponent: Infinity };
  }
}

/** Longest string a pattern with work O(2^bits * n^exponent) may run on. */
function safeLength(exponent: number, bits: number): number {
  if (exponent <= 1) return Infinity;
  if (exponent === 2) return Math.floor(Math.sqrt(MAX_QUADRATIC_WORK / Math.pow(2, bits)));
  return Math.floor(Math.pow(MAX_POLYNOMIAL_WORK, 1 / (exponent + 1)));
}

const verdicts = new Map<string, PatternRisk>();
const compiled = new Map<string, RegExp | null>();
/** Same caches for patterns compiled with the `u` flag (HTML `pattern` attributes). */
const unicodeVerdicts = new Map<string, PatternRisk>();
const unicodeCompiled = new Map<string, RegExp | null>();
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
 * (quadratic and above) only for strings longer than their safe length.
 * Verdicts are cached per pattern. `unicode` analyses the pattern as compiled by
 * `compilePattern(pattern, true)`.
 */
export function patternRisk(pattern: string, length?: number, unicode = false): string | null {
  const cache = unicode ? unicodeVerdicts : verdicts;
  let risk = cache.get(pattern);
  if (risk === undefined) risk = remember(cache, pattern, analysePattern(pattern, unicode));
  if (risk.unanalysable) return "too complex to analyse";
  if (risk.exponential) return "exponential backtracking: nested quantifier or overlapping alternatives";
  const limit = safeLength(risk.exponent, risk.bits ?? 0);
  if (limit === Infinity || (typeof length === "number" && length <= limit)) return null;
  return `polynomial backtracking (O(n^${risk.exponent})), so strings longer than ${limit} characters are refused`;
}

/** Whether `pattern` uses syntax that only exists with the `u` flag (`\p{...}`, `\P{...}`, `\u{...}`). */
function needsUnicode(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== "\\") continue;
    const next = pattern[i + 1];
    if ((next === "p" || next === "P" || next === "u") && pattern[i + 2] === "{") return true;
    i += 1; // skip the escaped character
  }
  return false;
}

/**
 * Compiles a JSON Schema `pattern`. Patterns are compiled without flags, as in
 * 1.6.0, unless they use `\p{...}`, `\P{...}` or `\u{...}` (which need the `u`
 * flag, and are invalid when the `u` compile fails rather than silently read as
 * literal text) or are only valid with `u`. Returns `null` for invalid patterns.
 *
 * `unicode` always compiles with `u`: used for patterns that came from an HTML
 * `pattern` attribute, which browsers match per code point (`v` flag).
 */
export function compilePattern(pattern: string, unicode = false): RegExp | null {
  const cache = unicode ? unicodeCompiled : compiled;
  const hit = cache.get(pattern);
  if (hit !== undefined) return hit;
  const attempt = (flags: string): RegExp | null => {
    try {
      return new RegExp(pattern, flags);
    } catch {
      return null;
    }
  };
  const re =
    unicode || needsUnicode(pattern) ? attempt("u") : (attempt("") ?? attempt("u"));
  return remember(cache, pattern, re);
}
