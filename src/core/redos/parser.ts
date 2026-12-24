import type { CharRanges } from "./char-ranges";
import {
  ALL,
  complementRanges,
  DIGIT_RANGES,
  FOLDABLE_RANGES,
  LINE_TERMINATOR_RANGES,
  normalizeRanges,
  rangesIntersect,
  SPACE_RANGES,
  WORD_RANGES
} from "./char-ranges";
import { propertyRanges } from "./property-ranges";

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export type RegexNode =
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

/** `node` read from right to left, which is how the engine matches a lookbehind. */
function reversed(node: RegexNode): RegexNode {
  switch (node.k) {
    case "seq":
      return { k: "seq", items: node.items.map(reversed).reverse() };
    case "alt":
      return { k: "alt", alts: node.alts.map(reversed) };
    case "rep":
      return { ...node, node: reversed(node.node) };
    default:
      return node;
  }
}

export class PatternParser {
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
    let backwards = false;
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
      backwards = true;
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
      this.lookarounds.push(backwards ? reversed(body) : body);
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
          const start = this.i;
          this.i = this.src.indexOf("}", start) + 1;
          return propertyRanges(this.src.slice(start, this.i));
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
