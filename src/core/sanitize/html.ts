import {
  blockScriptDestinationStarts,
  MARKDOWN_AUTOLINK_RE,
  MARKDOWN_INLINE_DEST_RE,
  MARKDOWN_REF_DEF_RE,
  MARKDOWN_SCRIPT_LINK_RE
} from "./markdown";
import { isScriptUrl, isScriptUrlList, UNSAFE_URL_PLACEHOLDER } from "./script-url";

/** Most passes of the repeat-until-stable tag removal (nested `<scr<script>ipt>`). */
const MAX_TAG_REMOVAL_PASSES = 16;

/** Most rounds of HTML removal + redaction + attribute scrubbing (each can enable the others). */
export const MAX_REDACT_SCRUB_PASSES = 4;

// Matches active-content blocks (<script>, <style>, <noscript>, <template>, <iframe>,
// <frame>, <frameset>, <object>, <embed>, <applet>) plus stray opening/closing tags and
// void tags that can load resources or alter navigation (<link>, <meta>, <base>).
// Removed by removeDangerousTags() with a linear scan (the equivalent regex
// `<(name)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(name)\b[^>]*>` is quadratic on unclosed tags).
const DANGEROUS_BLOCK_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet"
]);

const DANGEROUS_TAG_START_RE =
  /<(\/?)(script|style|noscript|template|iframe|frame|frameset|object|embed|applet|link|meta|base)\b/gi;

// Event-handler content attributes (`onclick`, `onerror`, ...). A bare `on` is not
// one, so text such as `Record<K, on>` keeps it.
const EVENT_HANDLER_NAME_RE = /^on[a-z0-9_-]+$/i;

const URL_ATTR_NAMES = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  "data",
  "poster",
  "background",
  "srcdoc",
  // SVG <animate>/<set attributeName="href"> can set the link target from these.
  "to",
  "from",
  "by",
  "values"
]);

const HTML_SPACE_RE = /[\t\n\f\r ]/;

/**
 * Scrubs the attributes of every start tag, following the HTML tokenizer's tag
 * states (so the browser sees the same attributes): a tag starts with `<` and an
 * ASCII letter, its name runs to whitespace, `/` or `>`, attribute names run to
 * whitespace, `/`, `>` or `=`, quotes only delimit a value right after `=`, and
 * `<` inside names or unquoted values is ordinary text. Event-handler attributes
 * are dropped, script URLs in URL attributes are replaced, and `<` / `>` inside
 * quoted values are re-emitted as `&lt;` / `&gt;` (the same attribute value for
 * the browser), so a value cannot end a bogus comment or a raw-text element
 * such as `<xmp>` / `<textarea>` early and smuggle in a tag. Removing an
 * attribute never joins its neighbours (`o onx=""nerror=` keeps a space).
 *
 * A tag that is not closed before the end of the text (no `>`, or an unclosed
 * quote) is not dropped by the browser in every tokenizer state: inside
 * `<title>`, a comment or CDATA it is text, and the next tag is live. So every
 * `<` that could start markup from there on is escaped as `&lt;`.
 *
 * In the output, every `<` followed by a letter starts a complete tag that
 * contains no other `<` and whose first `>` ends it (quoted `>` are entities),
 * which `cutHalfTag` relies on.
 */
export function scrubTagAttributes(text: string): string {
  let out = "";
  let from = 0;
  const n = text.length;
  let lt = text.indexOf("<");
  while (lt !== -1) {
    const first = text.charCodeAt(lt + 1);
    const isLetter = (first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a);
    if (!isLetter) {
      lt = text.indexOf("<", lt + 1);
      continue;
    }
    let i = lt + 1;
    while (i < n && !HTML_SPACE_RE.test(text[i]!) && text[i] !== "/" && text[i] !== ">") i += 1;
    let tag = text.slice(lt, i);
    let closed = false;
    while (i < n) {
      const sepStart = i;
      while (i < n && (HTML_SPACE_RE.test(text[i]!) || text[i] === "/")) i += 1;
      const sep = text.slice(sepStart, i);
      if (i >= n) break;
      if (text[i] === ">") {
        // A `>` that starts a line is a block-quote marker for Markdown, which removes
        // it: the tag would go on with the text behind it (`<img src=x\n> onerror=…`).
        // Whitespace before the `>` means nothing in HTML, so close on the same line.
        tag = closeOnSameLine(tag + sep) + ">";
        i += 1;
        closed = true;
        break;
      }
      // After a quoted value the next attribute may follow without a separator
      // (`x=""y`); keep one so a dropped attribute cannot join its neighbours.
      const gap = sep === "" ? " " : sep;
      // Attribute name (a leading `=` belongs to the name).
      const nameStart = i;
      i += 1;
      while (i < n && !HTML_SPACE_RE.test(text[i]!) && !"/>=".includes(text[i]!)) i += 1;
      const attrName = text.slice(nameStart, i);
      const wsStart = i;
      while (i < n && HTML_SPACE_RE.test(text[i]!)) i += 1;
      const wsAfterName = text.slice(wsStart, i);
      let eqAndValue = "";
      let value: string | undefined;
      if (text[i] === "=") {
        const eqStart = i;
        i += 1;
        while (i < n && HTML_SPACE_RE.test(text[i]!)) i += 1;
        const eq = text.slice(eqStart, i);
        const quote = text[i];
        if (quote === '"' || quote === "'") {
          const close = text.indexOf(quote, i + 1);
          if (close < 0) {
            i = n;
            break;
          }
          value = text.slice(i + 1, close);
          // Line breaks are encoded too (same value for the browser): Markdown ends an HTML
          // block at a blank line, and links rendered inside the quotes would close them.
          eqAndValue =
            eq +
            quote +
            value
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;")
              .replace(/\r\n?|\n/g, "&#10;") +
            quote;
          i = close + 1;
        } else {
          const valueStart = i;
          while (i < n && !HTML_SPACE_RE.test(text[i]!) && text[i] !== ">") i += 1;
          value = text.slice(valueStart, i);
          eqAndValue = eq + value;
        }
      } else {
        // No value: the whitespace after the name is the next separator.
        i = wsStart;
      }
      // Dropped with its separator; the next attribute gets `gap`, so it cannot
      // join the previous one.
      if (EVENT_HANDLER_NAME_RE.test(attrName)) continue;
      if (
        value !== undefined &&
        URL_ATTR_NAMES.has(attrName.toLowerCase()) &&
        isScriptUrlList(attrName, value)
      ) {
        tag += `${gap}${attrName}${wsAfterName}="${UNSAFE_URL_PLACEHOLDER}"`;
        continue;
      }
      tag += gap + attrName + (value === undefined ? "" : wsAfterName + eqAndValue);
    }
    if (!closed) {
      // Unterminated tag: escape every `<` that could start markup from here on.
      return out + text.slice(from, lt) + text.slice(lt).replace(/<(?=[A-Za-z/!?])/g, "&lt;");
    }
    // `<` inside a tag name, attribute name or unquoted value is text for the
    // browser; as `&lt;` it is the same value (names are never URL or handler
    // attributes), and the only `<` left in a tag is the one that starts it.
    out += text.slice(from, lt) + "<" + tag.slice(1).replace(/</g, "&lt;");
    from = i;
    lt = text.indexOf("<", i);
  }
  return from === 0 ? text : out + text.slice(from);
}

/** Drops trailing whitespace when it contains a line break. Linear. */
function closeOnSameLine(tag: string): string {
  let end = tag.length;
  let lineBreak = false;
  while (end > 0 && HTML_SPACE_RE.test(tag[end - 1]!)) {
    end -= 1;
    if (tag[end] === "\n" || tag[end] === "\r") lineBreak = true;
  }
  return lineBreak ? tag.slice(0, end) : tag;
}

/** Removes `<!--...-->` comments (an unterminated `<!--` is left as is). Linear. */
function removeHtmlComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open < 0) break;
    const close = text.indexOf("-->", open + 4);
    if (close < 0) break;
    out += text.slice(from, open);
    from = close + 3;
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * One pass of active-content removal: `<name ...>...</name>` blocks for the block
 * tags (closing tag matched case-insensitively), otherwise single opening or
 * closing tags (`<link>`, `<meta>`, `<base>`, stray `<script>` / `</iframe>`).
 * Same result as the regex it replaces, but linear: the next `>` and each
 * block's next closing tag are looked up at most once per position.
 */
function removeDangerousTags(text: string): string {
  let out = "";
  let from = 0;
  let gtAt = -2; // cached text.indexOf(">", p) for p <= gtAt; -1 = none left
  const nextGt = (p: number): number => {
    if (gtAt === -1 || (gtAt >= p && gtAt !== -2)) return gtAt;
    gtAt = text.indexOf(">", p);
    return gtAt;
  };
  const closeAt = new Map<string, { at: number; end: number }>();
  const nextClose = (name: string, p: number): { at: number; end: number } => {
    const cached = closeAt.get(name);
    if (cached && (cached.at === -1 || cached.at >= p)) return cached;
    const re = new RegExp(`<\\/${name}\\s*>`, "gi");
    re.lastIndex = p;
    const m = re.exec(text);
    const found = m ? { at: m.index, end: m.index + m[0].length } : { at: -1, end: -1 };
    closeAt.set(name, found);
    return found;
  };
  DANGEROUS_TAG_START_RE.lastIndex = 0;
  for (
    let m = DANGEROUS_TAG_START_RE.exec(text);
    m !== null;
    m = DANGEROUS_TAG_START_RE.exec(text)
  ) {
    const start = m.index;
    const gt = nextGt(start + m[0].length);
    if (gt < 0) break; // every remaining tag needs a `>`
    const name = m[2]!.toLowerCase();
    let end = gt + 1;
    if (!m[1] && DANGEROUS_BLOCK_TAGS.has(name)) {
      const close = nextClose(name, end);
      if (close.at >= 0) end = close.end;
    }
    out += text.slice(from, start);
    from = end;
    DANGEROUS_TAG_START_RE.lastIndex = end;
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * Removes comments and active-content tags and blocks Markdown script links.
 * Attribute scrubbing is not done here: it must be the last step that changes
 * markup (see sanitizeString).
 */
export function stripHtml(raw: string): string {
  let text = raw;
  let previous: string;
  let passes = 0;
  // Repeat until stable so nested/obfuscated constructs (e.g. "<scr<script>ipt>",
  // or a comment that appears once a tag is removed) cannot reassemble.
  do {
    previous = text;
    text = removeDangerousTags(removeHtmlComments(text));
    passes += 1;
  } while (text !== previous && passes < MAX_TAG_REMOVAL_PASSES);
  if (text !== previous) {
    // Still reassembling after many passes (adversarial nesting): neutralise every tag.
    text = text.replace(/</g, "&lt;");
  }
  text = text.replace(MARKDOWN_SCRIPT_LINK_RE, `$1${UNSAFE_URL_PLACEHOLDER}`);
  const blockScriptDestination = (match: string, prefix: string, dest: string): string => {
    const inner = dest.startsWith("<") && dest.endsWith(">") ? dest.slice(1, -1) : dest;
    return isScriptUrl(inner) ? `${prefix}${UNSAFE_URL_PLACEHOLDER}` : match;
  };
  text = text.replace(MARKDOWN_INLINE_DEST_RE, blockScriptDestination);
  text = text.replace(MARKDOWN_REF_DEF_RE, blockScriptDestination);
  text = text.replace(MARKDOWN_AUTOLINK_RE, (match: string, url: string) =>
    isScriptUrl(url) ? `<${UNSAFE_URL_PLACEHOLDER}>` : match
  );
  return blockScriptDestinationStarts(text);
}
