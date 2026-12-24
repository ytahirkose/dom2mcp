/**
 * Characters nobody sees but a model reads: soft hyphen, combining grapheme joiner,
 * Arabic letter mark, Hangul fillers, Mongolian vowel separator, zero-width and bidi
 * controls, invisible operators, BOM, interlinear annotations, tag characters ("ASCII
 * smuggling") and variation selectors 17-256 ("variation-selector smuggling").
 * VS1-VS16 stay: emoji need them.
 */
const INVISIBLE_RE =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: each one is removed on its own
  /[\u00AD\u034F\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

const JOINER_RE = /[\u200C\u200D]/g;

/** Scripts whose spelling uses ZWNJ / ZWJ between letters (Persian, Indic, ...). */
const JOINING_SCRIPT_RE =
  /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Nko}\p{Script=Mongolian}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}]$/u;

/** Hair components (U+1F9B0-1F9B3) are joined like pictographs but not classified as such. */
const PICTOGRAPH_RE = /^[\p{Extended_Pictographic}\u{1F9B0}-\u{1F9B3}]$/u;

/** What may stand before the ZWJ of an emoji sequence: a pictograph, VS16 or a skin tone. */
const PICTOGRAPH_END_RE =
  /^(?:[\p{Extended_Pictographic}\u{1F9B0}-\u{1F9B3}]|\p{Emoji_Modifier}|\uFE0F)$/u;

function codePointBefore(text: string, index: number): string {
  const low = (text.charCodeAt(index - 1) & 0xfc00) === 0xdc00;
  return text.slice(Math.max(0, index - (low ? 2 : 1)), index);
}

/**
 * Removes invisible characters. A single ZWJ / ZWNJ stays between two emoji or two
 * letters of a script that needs it. Never next to ASCII, so a joiner cannot split
 * `<script>` or `javascript:` past the later checks.
 */
export function stripInvisible(raw: string): string {
  const text = raw.replace(INVISIBLE_RE, "");
  return text.replace(JOINER_RE, (joiner, index: number) => {
    const before = codePointBefore(text, index);
    const after = String.fromCodePoint(text.codePointAt(index + 1) ?? 0);
    const inWord = JOINING_SCRIPT_RE.test(before) && JOINING_SCRIPT_RE.test(after);
    const inEmoji =
      joiner === "\u200D" && PICTOGRAPH_END_RE.test(before) && PICTOGRAPH_RE.test(after);
    return inWord || inEmoji ? joiner : "";
  });
}
