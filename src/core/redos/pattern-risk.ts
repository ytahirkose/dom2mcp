import {
  loopingStates,
  MAX_AMBIGUITY_BITS,
  pairAnalysis,
  polynomialDegree,
  resetBudget,
  toAutomaton
} from "./ambiguity";
import type { CharRanges } from "./char-ranges";
import { intersectRanges, rangesIntersect } from "./char-ranges";
import { build, Nfa } from "./nfa";
import type { RegexNode } from "./parser";
import { PatternParser } from "./parser";
import { simulatePaths } from "./path-cost";

/**
 * Backtracking work allowed for one string, in regex engine steps (V8 on a desktop:
 * roughly 1-5 ns each). A pattern with work `factor * n^e` for n characters runs only
 * on strings up to its safe length: 5,000 for an unambiguous quadratic pattern
 * (measured 12-75 ms). From cubic on, n^(e+1) must also stay below
 * `MAX_POLYNOMIAL_WORK` (cubic: 100, quartic: 39), which leaves one degree (a factor
 * of n) of headroom if the exponent was underestimated.
 */
const MAX_WORK = 2.5e7;

const MAX_POLYNOMIAL_WORK = 1e8;

/**
 * A linear pattern whose limit is at least this long is not reported unless a longer
 * string is really tested.
 */
const LONG_ENOUGH = 100_000;

/** One term `factor * n^exponent` of a pattern's work. */
interface Work {
  exponent: number;
  factor: number;
}

interface PatternRisk {
  /** Exponential or large finite ambiguity: rejected whatever the input length. */
  exponential: boolean;
  /** Set when the pattern could not be parsed or analysed within budget. */
  unanalysable?: boolean;
  /** The pattern itself and its lookarounds. */
  work: Work[];
}

interface BodyAnalysis {
  exponential: boolean;
  /** log2 of the finite ambiguity along the worst diamond chain. */
  bits: number;
  /** Polynomial ambiguity degree (0: finitely ambiguous). */
  degree: number;
  /** Paths walked per input character (loops), or per start position (no loops). */
  paths: number;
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
  const linear: BodyAnalysis = {
    exponential: false,
    bits: 0,
    degree: 0,
    paths: 1,
    loops: false,
    loopCanFail: false
  };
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
  const cost = simulatePaths(a, nfa.entries, degree);
  if (pairs.bits > 0 && cost.exceeded) return exponential;
  const loops = looping.length > 0;
  return {
    exponential: false,
    bits: pairs.bits,
    degree,
    paths: loops ? cost.peak : cost.total,
    loops,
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
function lookaroundsIn(
  node: RegexNode,
  repeated: boolean,
  out: Array<{ id: number; repeated: boolean }>
): void {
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
  resetBudget();
  try {
    const parser = new PatternParser(pattern, unicode);
    const root = parser.parse();
    const unanchored = !isAnchored(root);
    const assertions = parser.assertions || (unanchored && containsBol(root));
    const bodies = [root, ...parser.lookarounds];
    const info = bodies.map((body) => analyseNode(body));
    if (info.some((x) => x.exponential)) return { exponential: true, work: [] };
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
    const ambiguity = 2 ** info.reduce((sum, x) => sum + x.bits, 0);
    // Paths of a body, times those of the body that runs it at every position.
    const pathsOf = (index: number): number =>
      info[index]!.paths * (repeated[index] ? pathsOf(parent[index]!) : 1);
    return {
      exponential: false,
      work: bodies.map((_, index) => {
        // Half: a failing run walks about n^2 / 2 positions, and pairs of paths are common.
        const paths = pathsOf(index) / 2;
        // Without loops, one start position costs a constant: an unanchored pattern is linear.
        const constant = index === 0 && !unanchored && !info[0]!.loops;
        const exponent = constant ? 0 : Math.max(1, workOf(index));
        return {
          exponent,
          factor: exponent <= 2 ? Math.max(ambiguity, paths) : Math.max(1, paths)
        };
      })
    };
  } catch {
    return { exponential: true, unanalysable: true, work: [] };
  }
}

/** Longest string a pattern with this work may run on. */
function safeLength({ exponent, factor }: Work): number {
  if (exponent === 0) return Infinity;
  const limit = (MAX_WORK / factor) ** (1 / exponent);
  return Math.floor(
    exponent <= 2 ? limit : Math.min(limit, MAX_POLYNOMIAL_WORK ** (1 / (exponent + 1)))
  );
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

function analyse(pattern: string, unicode: boolean): PatternRisk {
  const cache = unicode ? unicodeVerdicts : verdicts;
  return cache.get(pattern) ?? remember(cache, pattern, analysePattern(pattern, unicode));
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
  const risk = analyse(pattern, unicode);
  if (risk.unanalysable) return "too complex to analyse";
  if (risk.exponential)
    return "exponential backtracking: nested quantifier or overlapping alternatives";
  let worst: Work = { exponent: 0, factor: 1 };
  for (const work of risk.work) if (safeLength(work) < safeLength(worst)) worst = work;
  const limit = safeLength(worst);
  if (length === undefined ? worst.exponent <= 1 && limit >= LONG_ENOUGH : length <= limit) {
    return null;
  }
  return `polynomial backtracking (O(n^${worst.exponent})), so strings longer than ${limit} characters are refused`;
}

/** Estimated worst-case engine steps of `pattern` on a string of `length` characters. */
export function patternWork(pattern: string, length: number, unicode = false): number {
  let steps = 0;
  for (const { exponent, factor } of analyse(pattern, unicode).work) {
    steps += factor * length ** exponent;
  }
  return steps;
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
  const re = unicode || needsUnicode(pattern) ? attempt("u") : (attempt("") ?? attempt("u"));
  return remember(cache, pattern, re);
}
