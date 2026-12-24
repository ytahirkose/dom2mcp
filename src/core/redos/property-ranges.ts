import type { CharRanges } from "./char-ranges";
import { MAX_CODE_POINT } from "./char-ranges";

const cache = new Map<string, CharRanges>();
const MAX_CACHED = 32;
/** Planes 4-13 are unassigned, so one code point answers for all of them (saves half the time). */
const UNASSIGNED: [number, number] = [0x40000, 0xdffff];

/**
 * Code points matched by a property escape such as `p{L}`, read off the engine's own
 * regex, so they are exact (a negated class needs that: over-approximating the
 * property would under-approximate its complement). 20-40 ms, once per property.
 */
export function propertyRanges(property: string): CharRanges {
  const hit = cache.get(property);
  if (hit) return hit;
  const runs = new RegExp(`\\${property}+`, "gu");
  const ranges: CharRanges = [];
  const add = (lo: number, hi: number): void => {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === lo - 1) last[1] = hi;
    else ranges.push([lo, hi]);
  };
  // The only property that differs inside those planes
  const skip = !/noncharacter|nchar/i.test(property);
  // 1024 per block: no block has both halves of a surrogate pair.
  for (let start = 0; start <= MAX_CODE_POINT; start += 1024) {
    if (skip && start === UNASSIGNED[0]) {
      if (String.fromCodePoint(start).match(runs)) add(...UNASSIGNED);
      start = UNASSIGNED[1] + 1;
    }
    const block = String.fromCodePoint(...Array.from({ length: 1024 }, (_, i) => start + i));
    const unit = start > 0xffff ? 2 : 1;
    for (const run of block.matchAll(runs)) {
      const lo = start + run.index / unit;
      add(lo, lo + run[0].length / unit - 1);
    }
  }
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(property, ranges);
  return ranges;
}
