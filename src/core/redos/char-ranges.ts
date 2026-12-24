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
 *    simulation that counts the live paths for the worst next character, over
 *    the whole NFA and from every alternative and repeat body. Above 1024 paths
 *    the pattern is rejected; below, the count is a factor of the work
 *    (`\s*.{0,200}$` walks 200 paths per position).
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
 * "any text" when the group is still open),
 * `(?i:...)` as case-insensitive for every letter (`(?s:...)` and `(?m:...)` are
 * followed exactly). Anything the analysis cannot
 * finish within its step budget is rejected.
 *
 * Not a proof of safety: the exponential check is exact only for the regular
 * part of a pattern, the finite-ambiguity score is an estimate (the diamond
 * chain follows one pair of runs, the greedy simulation one input per start), and
 * backtracking engines are modelled approximately; the length gates are the
 * defence in depth for what the analysis misjudges. See SECURITY.md.
 */

/** Inclusive code-point ranges, sorted and non-overlapping. */
export type CharRanges = Array<[number, number]>;

export const MAX_CODE_POINT = 0x10ffff;

export const ALL: CharRanges = [[0, MAX_CODE_POINT]];

export const DIGIT_RANGES: CharRanges = [[0x30, 0x39]];

export const WORD_RANGES: CharRanges = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a]
];

export const SPACE_RANGES: CharRanges = [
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

export const LINE_TERMINATOR_RANGES: CharRanges = [
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x2028, 0x2029]
];

/** Letters and everything non-ASCII: what case-insensitive matching may fold. */
export const FOLDABLE_RANGES: CharRanges = [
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

export function intersectRanges(a: CharRanges, b: CharRanges): CharRanges {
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
