import {
  isScriptUrl,
  mayStartScriptUrl,
  SCRIPT_URL_FIRST_CHAR_RE,
  UNSAFE_URL_PLACEHOLDER
} from "./script-url";

// Markdown links/images whose target uses a script-capable scheme (including angle-bracketed URLs).
const MARKDOWN_SCRIPT_SCHEME =
  "(?:javascript\\s*:|vbscript\\s*:|data\\s*:\\s*(?:text\\/html|image\\/svg\\+xml|application\\/xhtml\\+xml))";

export const MARKDOWN_SCRIPT_LINK_RE: RegExp = new RegExp(
  `(\\]\\(\\s*)(?:<\\s*${MARKDOWN_SCRIPT_SCHEME}[^<>\\n]*>|${MARKDOWN_SCRIPT_SCHEME}(?:[^()\\s]|\\([^()\\s]*\\))*)`,
  "gi"
);

// Any inline Markdown link/image destination: `](<dest>)` or `](dest)` with one level of
// balanced parentheses. CommonMark decodes HTML entities inside destinations, so the
// destination is re-checked with `isScriptUrl()` (which decodes entities) below.
// `<[^<>\n]*>` keeps the scan for `>` from restarting at every `](<` (linear). It
// misses `<dest>` with an escaped `\<` inside, which CommonMark allows; the
// destination-start check (MARKDOWN_DEST_START_RE) covers that and every other case.
export const MARKDOWN_INLINE_DEST_RE: RegExp = /(\]\(\s*)(<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))+)/g;

// Markdown link reference definitions: `[label]: destination`, also inside block
// quotes and list items (`> [x]: ...`, `- [x]: ...`). Markers and whitespace
// alternate, so the prefix is unambiguous (no backtracking blow-up).
export const MARKDOWN_REF_DEF_RE: RegExp =
  /^((?:[ \t]*(?:>|[-+*]|\d{1,9}[.)]))*[ \t]*\[[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?)(<[^<>\n]*>|\S+)/gm;

// CommonMark autolinks: `<scheme:...>`.
export const MARKDOWN_AUTOLINK_RE: RegExp = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/g;

// Start of every possible Markdown destination: after `](` (inline link or image)
// and after `]:` (reference definition), optionally `<`. Each start is checked on
// its own, without consuming the text after it, so a destination cannot hide
// another one, and the result does not depend on how the rest of the link parses
// (escaped `\<` or `\]`, overlapping links, nested brackets).
// Between the start and the destination any line break (LF, CRLF, CR) and block-quote
// marker may stand (`> [x]:\n> javascript:...`).
const MARKDOWN_DEST_START_RE = /\][(:][\s>]*(<?)/g;

// Destination text: up to whitespace or a delimiter, or for `<dest>` up to `>` or
// a line break. At most MARKDOWN_DEST_CHECK_CHARS are read per start (so
// overlapping `](<` starts stay linear); a longer one is judged fail-closed.
const MARKDOWN_DEST_CHECK_CHARS = 256;

const MARKDOWN_DEST_TOKEN_RE = /[^\s<>()[\]]{0,257}/y;

const MARKDOWN_ANGLE_DEST_TOKEN_RE = /[^\n>]{0,257}/y;

/**
 * Checks the destination after every `](` and `]:` independently and breaks the
 * script-capable ones: `](javascript:x)` becomes `](#blocked javascript:x)`, which
 * is no longer a link to that URL (a destination cannot contain a space).
 */
export function blockScriptDestinationStarts(text: string): string {
  return text.replace(MARKDOWN_DEST_START_RE, (match: string, angle: string, offset: number) => {
    const tokenRe = angle ? MARKDOWN_ANGLE_DEST_TOKEN_RE : MARKDOWN_DEST_TOKEN_RE;
    tokenRe.lastIndex = offset + match.length;
    const token = tokenRe.exec(text)?.[0] ?? "";
    // Fast path: a script URL starts with j, v or d, possibly behind control
    // characters, spaces, an entity or a backslash escape.
    if (!SCRIPT_URL_FIRST_CHAR_RE.test(token)) return match;
    const blocked =
      token.length > MARKDOWN_DEST_CHECK_CHARS
        ? mayStartScriptUrl(token.slice(0, MARKDOWN_DEST_CHECK_CHARS))
        : isScriptUrl(token);
    if (!blocked) return match;
    return `${match.slice(0, match.length - angle.length)}${UNSAFE_URL_PLACEHOLDER} `;
  });
}
