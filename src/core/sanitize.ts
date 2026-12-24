import type { SanitizeOptions } from "../types";

const DEFAULT_SENSITIVE_PATTERNS = [
  "password",
  "passwords",
  "token",
  "secret",
  "secrets",
  "authorization",
  "cookie",
  "cookies",
  "apikey",
  "creditcard",
  "ssn",
  "credential",
  "credentials",
  "passphrase",
  "passwd",
  "pwd",
  "apikeys",
  "accesstokens",
  "refreshtokens",
  "authtokens",
  // Matched as whole words / word combinations (see isSensitiveKey), so e.g.
  // "auth" matches `auth`, `authHeader`, `x-auth` but not `author` / `authority`.
  "auth",
  "jwt",
  "bearer",
  "privatekey",
  "accesskey",
  "signingkey",
  "encryptionkey",
  "sessionid",
  "sessiontoken",
  "sessionkey",
  "sid",
  "csrf",
  "xsrf",
  "cvv",
  "cvc"
];

const DEFAULT_MAX_OUTPUT_CHARS = 8000;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_ARRAY_LENGTH = 100;
const DEFAULT_MAX_TOTAL_CHARS = 32_000;
const DEFAULT_REDACTED_PLACEHOLDER = "[REDACTED]";
const TRUNCATION_SUFFIX = "... [TRUNCATED]";

/** Most passes of the repeat-until-stable tag removal (nested `<scr<script>ipt>`). */
const MAX_TAG_REMOVAL_PASSES = 16;
/** Most rounds of HTML removal + redaction + attribute scrubbing (each can enable the others). */
const MAX_REDACT_SCRUB_PASSES = 4;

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
// Markdown links/images whose target uses a script-capable scheme (including angle-bracketed URLs).
const MARKDOWN_SCRIPT_SCHEME =
  "(?:javascript\\s*:|vbscript\\s*:|data\\s*:\\s*(?:text\\/html|image\\/svg\\+xml|application\\/xhtml\\+xml))";
const MARKDOWN_SCRIPT_LINK_RE = new RegExp(
  `(\\]\\(\\s*)(?:<\\s*${MARKDOWN_SCRIPT_SCHEME}[^<>\\n]*>|${MARKDOWN_SCRIPT_SCHEME}(?:[^()\\s]|\\([^()\\s]*\\))*)`,
  "gi"
);
// Any inline Markdown link/image destination: `](<dest>)` or `](dest)` with one level of
// balanced parentheses. CommonMark decodes HTML entities inside destinations, so the
// destination is re-checked with `isScriptUrl()` (which decodes entities) below.
// `<[^<>\n]*>` keeps the scan for `>` from restarting at every `](<` (linear). It
// misses `<dest>` with an escaped `\<` inside, which CommonMark allows; the
// destination-start check (MARKDOWN_DEST_START_RE) covers that and every other case.
const MARKDOWN_INLINE_DEST_RE = /(\]\(\s*)(<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))+)/g;
// Markdown link reference definitions: `[label]: destination`, also inside block
// quotes and list items (`> [x]: ...`, `- [x]: ...`). Markers and whitespace
// alternate, so the prefix is unambiguous (no backtracking blow-up).
const MARKDOWN_REF_DEF_RE =
  /^((?:[ \t]*(?:>|[-+*]|\d{1,9}[.)]))*[ \t]*\[[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?)(<[^<>\n]*>|\S+)/gm;
// CommonMark autolinks: `<scheme:...>`.
const MARKDOWN_AUTOLINK_RE = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/g;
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
// Fast path: anything else cannot become a script scheme. A token that is only
// padding stays a candidate, since its scheme may follow past the cap.
// eslint-disable-next-line no-control-regex
const SCRIPT_URL_FIRST_CHAR_RE = /^[\u0000-\u0020]*(?:[jvd&\\]|$)/i;
const SCRIPT_URL_SCHEMES = [
  "javascript:",
  "vbscript:",
  "data:text/html",
  "data:image/svg+xml",
  "data:application/xhtml+xml"
];
const SCRIPT_URL_SCHEME_RE =
  /^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i;
const UNSAFE_URL_PLACEHOLDER = "#blocked";

// Matches zero-width characters, bidirectional overrides, formatting chars, BOM, and Unicode tag smuggling blocks.
const INVISIBLE_UNICODE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

// Value-level secret detectors applied before truncation.
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
// JWTs: same matches as `\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b`
// (1.7.0), found by redactJwts() in linear time.
const JWT_START_RE = /\beyJ/g;
const BASE64URL_RUN_RE = /[A-Za-z0-9_-]*/y;
const JWT_TAIL_RE = /\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/y;
// `Authorization: Basic <base64>` (standard or URL-safe). Only with the header name,
// and only when the value decodes to `user:password` (see redactBasicAuth), so
// prose such as "Authorization: Basic auth is required" is kept.
const BASIC_AUTH_HEADER_RE = /\b(Authorization\s*:\s*Basic\s+)([A-Za-z0-9+/_-]{4,}={0,2})(?![A-Za-z0-9+/_=-])/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const OPENAI_KEY_RE = /\bsk-[A-Za-z0-9_-]{10,}\b/g;
const GITHUB_CLASSIC_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{12,}\b/g;
const STRIPE_KEY_RE = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const URL_BASIC_AUTH_RE =
  /\b((?:https?|wss?|ftps?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/)([^:@/\s]*):([^@/\s]+)@/gi;

interface SanitizeStringOptions {
  /** `placeholder` with its markup scrubbed (used where it replaces a whole value). */
  safePlaceholder: string;
  maxOutputChars: number;
  stripHtmlTags: boolean;
  stripInvisibleUnicode: boolean;
  redactSecrets: boolean;
  placeholder: string;
}

interface TreeBudget {
  used: number;
  limit: number;
  maxDepth: number;
  maxArrayLength: number;
}

function normalizeKey(key: string): { compact: string; words: string[] } {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return {
    compact: words.join(""),
    words
  };
}

const longestPattern = new WeakMap<Set<string>, number>();

function isSensitiveKey(key: string, sensitiveSet: Set<string>): boolean {
  const { compact, words } = normalizeKey(key);
  if (sensitiveSet.has(key.toLowerCase()) || sensitiveSet.has(compact)) {
    return true;
  }

  for (const word of words) {
    if (sensitiveSet.has(word)) {
      return true;
    }
  }

  // Match multi-word combinations (e.g. "user_api_key" -> "apikey", "userCreditCard" -> "creditcard").
  // A combination longer than the longest pattern cannot match, which keeps this
  // linear in the key length (keys can come from page data).
  let maxLength = longestPattern.get(sensitiveSet);
  if (maxLength === undefined) {
    maxLength = 0;
    for (const pattern of sensitiveSet) maxLength = Math.max(maxLength, pattern.length);
    longestPattern.set(sensitiveSet, maxLength);
  }
  for (let start = 0; start < words.length; start += 1) {
    let joined = words[start]!;
    for (let end = start + 1; end < words.length && joined.length < maxLength; end += 1) {
      joined += words[end]!;
      if (sensitiveSet.has(joined)) {
        return true;
      }
    }
  }

  return false;
}

function redactStringSecrets(text: string, placeholder: string): string {
  // Replacement functions, not strings: a custom placeholder such as "<$&>" must
  // not be read as a replacement pattern (which would re-insert the secret).
  const literal = (): string => placeholder;
  return redactJwts(text, placeholder)
    .replace(URL_BASIC_AUTH_RE, (_match, protocol: string) => `${protocol}${placeholder}@`)
    .replace(PEM_PRIVATE_KEY_RE, literal)
    .replace(BEARER_TOKEN_RE, literal)
    .replace(STRIPE_KEY_RE, literal)
    .replace(OPENAI_KEY_RE, literal)
    .replace(SLACK_TOKEN_RE, literal)
    .replace(GOOGLE_API_KEY_RE, literal)
    .replace(GITHUB_PAT_RE, literal)
    .replace(GITHUB_CLASSIC_TOKEN_RE, literal)
    .replace(AWS_ACCESS_KEY_RE, literal)
    // Last, so the 1.7.0 detectors above see every token whole.
    .replace(BASIC_AUTH_HEADER_RE, (match: string, prefix: string, value: string) =>
      decodesToCredentials(value) ? `${prefix}${placeholder}` : match
    );
}

/**
 * For a destination cut after MARKDOWN_DEST_CHECK_CHARS: whether the part read
 * so far is, or could still become, a script URL (fail closed on padding).
 */
function mayStartScriptUrl(head: string): boolean {
  if (isScriptUrl(head)) return true;
  const decoded = decodeNumericEntitiesForCheck(head.replace(/&#?[0-9a-z]*$/i, ""))
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\\$/, "");
  // eslint-disable-next-line no-control-regex
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return SCRIPT_URL_SCHEMES.some((scheme) => scheme.startsWith(compact));
}

/** Whether a Basic auth value is base64 (or base64url) of `user:password`. */
function decodesToCredentials(value: string): boolean {
  const body = value.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (body.length % 4 === 1 || typeof atob !== "function") return false;
  try {
    return atob(body + "=".repeat((4 - (body.length % 4)) % 4)).includes(":");
  } catch {
    return false;
  }
}

/**
 * Replaces JWTs. Equivalent to the 1.7.0 regex: its first segment is greedy over
 * base64url characters and must be followed by `.`, so it always spans the whole
 * base64url run after `eyJ`; a start that fails therefore fails for every later
 * start in the same run, and the scan resumes after the run (linear time).
 */
function redactJwts(text: string, placeholder: string): string {
  let out = "";
  let from = 0;
  JWT_START_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JWT_START_RE.exec(text)) !== null) {
    BASE64URL_RUN_RE.lastIndex = m.index + 3;
    BASE64URL_RUN_RE.exec(text);
    const runEnd = BASE64URL_RUN_RE.lastIndex;
    JWT_TAIL_RE.lastIndex = runEnd;
    if (runEnd - m.index >= 7 && JWT_TAIL_RE.exec(text)) {
      out += text.slice(from, m.index) + placeholder;
      from = JWT_TAIL_RE.lastIndex;
      JWT_START_RE.lastIndex = from;
    } else {
      JWT_START_RE.lastIndex = runEnd;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

function decodeNumericEntitiesForCheck(text: string): string {
  return text
    .replace(/&(colon|tab|newline);?/gi, (_m, name: string) => {
      const lower = name.toLowerCase();
      if (lower === "colon") return ":";
      if (lower === "tab") return "\t";
      return "\n";
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function isScriptUrl(rawValue: string): boolean {
  const unquoted = rawValue.replace(/^["']|["']$/g, "");
  // Markdown removes backslash escapes before ASCII punctuation (`javascript\:`).
  const decoded = decodeNumericEntitiesForCheck(unquoted).replace(
    /\\([!-/:-@[-`{-~])/g,
    "$1"
  );
  // Browsers ignore ASCII whitespace / control chars inside the scheme.
  // eslint-disable-next-line no-control-regex
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "");
  return SCRIPT_URL_SCHEME_RE.test(compact);
}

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
function scrubTagAttributes(text: string): string {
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
            value.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r\n?|\n/g, "&#10;") +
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

/** SVG animation `values` is a `;`-separated list; every entry can become the href. */
function isScriptUrlList(attrName: string, value: string): boolean {
  if (attrName.toLowerCase() === "values") {
    // Decode first: `&#59;` is a `;` for the browser.
    return decodeNumericEntitiesForCheck(value)
      .split(";")
      .some((part) => isScriptUrl(part));
  }
  return isScriptUrl(value);
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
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
  let m: RegExpExecArray | null;
  while ((m = DANGEROUS_TAG_START_RE.exec(text)) !== null) {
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
function stripHtml(raw: string): string {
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

/**
 * Checks the destination after every `](` and `]:` independently and breaks the
 * script-capable ones: `](javascript:x)` becomes `](#blocked javascript:x)`, which
 * is no longer a link to that URL (a destination cannot contain a space).
 */
function blockScriptDestinationStarts(text: string): string {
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

/** Removes every trailing `<` (a loop, because `/<+$/` is quadratic). */
function dropTrailingLt(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "<") end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function sanitizeString(raw: string, opts: SanitizeStringOptions): string {
  let text = raw;
  // Strip invisible Unicode BEFORE HTML/URL scrubbing. Stripping it afterwards would
  // reassemble payloads that were split by zero-width characters, e.g.
  // `<scr\u200Bipt>` -> `<script>` or `java\u200Bscript:` -> `javascript:`.
  if (opts.stripInvisibleUnicode) {
    text = text.replace(INVISIBLE_UNICODE_RE, "");
  }
  // Redaction and scrubbing can enable each other: a placeholder can complete
  // markup or a Markdown link (`[REDACTED](javascript:...)` from
  // `sk-...(javascript:...)`), and a removed attribute can join the parts of a
  // secret, or complete a Markdown destination. Repeat until nothing changes the
  // text (bounded; usually one pass plus a confirming one). Attribute scrubbing
  // is always the last step that rewrites markup; truncation only cuts.
  text = redactAndScrub(text, opts);
  if (opts.maxOutputChars > 0 && text.length > opts.maxOutputChars) {
    text = truncate(text, opts.maxOutputChars, opts.stripHtmlTags);
  }
  // A bare `<` at the end could start a tag together with whatever text the
  // caller appends next (another sanitized output, for example).
  // It is dropped instead when the escape would exceed the limit.
  if (opts.stripHtmlTags && text.endsWith("<")) {
    const escaped = `${text.slice(0, -1)}&lt;`;
    if (opts.maxOutputChars > 0 && escaped.length > opts.maxOutputChars) {
      text = dropTrailingLt(text);
    } else {
      text = escaped;
    }
  }
  return text;
}

/**
 * Drops a tag cut in half by truncation. Scrubbed text has no unterminated tag
 * (see scrubTagAttributes), so only the last `<` can start one: when it starts
 * markup and no `>` follows it, the text is cut before it.
 */
function cutHalfTag(text: string): string {
  const lt = text.lastIndexOf("<");
  if (lt < 0 || text.indexOf(">", lt) >= 0) return text;
  const next = text[lt + 1];
  return next === undefined || /[A-Za-z/!?]/.test(next) ? text.slice(0, lt) : text;
}

/**
 * The redaction/scrub rounds of sanitizeString. Exported for tests only (not
 * part of the package API): `maxRounds` lets them reach the fail-closed path.
 */
export function redactAndScrub(
  raw: string,
  opts: Pick<SanitizeStringOptions, "stripHtmlTags" | "redactSecrets" | "placeholder">,
  maxRounds: number = MAX_REDACT_SCRUB_PASSES
): string {
  let text = raw;
  let stable = !opts.stripHtmlTags && !opts.redactSecrets;
  for (let pass = 0; pass < maxRounds && !stable; pass += 1) {
    const before = text;
    if (opts.stripHtmlTags) text = stripHtml(text);
    if (opts.redactSecrets) {
      const redacted = redactStringSecrets(text, opts.placeholder);
      text = opts.stripHtmlTags && redacted !== text ? stripHtml(redacted) : redacted;
    }
    if (opts.stripHtmlTags) text = scrubTagAttributes(text);
    stable = text === before;
  }
  // Fail closed: if the text was still changing after the last round, neutralise
  // what is left instead of returning a result no round has checked.
  if (!stable && opts.stripHtmlTags) text = neutraliseMarkup(text);
  return text;
}

/**
 * Last resort when the redaction/scrub rounds did not converge: escape every `<`
 * (no tag, comment or autolink can remain) and break every Markdown destination
 * (`](` -> `]\(`, `]:` -> `]\:`), so no link can remain either.
 */
function neutraliseMarkup(text: string): string {
  return text.replace(/</g, "&lt;").replace(/\]([(:])/g, "]\\$1");
}

/** HTML removal and attribute scrubbing only (no redaction or truncation). */
function scrubMarkup(text: string): string {
  return scrubTagAttributes(stripHtml(text));
}

/** Cuts `text` before index `end`, never between the two halves of a surrogate pair. */
function sliceWhole(text: string, end: number): string {
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/**
 * Shortens `text` to at most `limit` characters, with the truncation marker when
 * it fits. With `html`, a tag cut in half is dropped.
 */
function truncate(text: string, limit: number, html: boolean): string {
  const fits = limit >= TRUNCATION_SUFFIX.length;
  let kept = sliceWhole(text, fits ? limit - TRUNCATION_SUFFIX.length : limit);
  if (html) {
    kept = cutHalfTag(kept);
    // Never cut an `&lt;` that the scrubber wrote in half, and then never end on a
    // bare `<` (it could start a tag with the next output).
    const amp = kept.lastIndexOf("&");
    if (amp >= 0 && amp > kept.length - 4 && text.startsWith("&lt;", amp)) kept = kept.slice(0, amp);
    kept = dropTrailingLt(kept);
  }
  return fits ? kept + TRUNCATION_SUFFIX : kept;
}

function consumeStringBudget(text: string, budget: TreeBudget, html = false): string {
  if (budget.limit <= 0 || !Number.isFinite(budget.limit)) {
    return text;
  }
  const needed = text.length + 2;
  if (budget.used + needed <= budget.limit) {
    budget.used += needed;
    return text;
  }

  const available = Math.max(0, budget.limit - budget.used - 2);
  budget.used = budget.limit;
  if (available === 0) {
    return "";
  }
  return truncate(text, available, html);
}

function consumeScalarBudget(serializedLength: number, budget: TreeBudget): void {
  if (budget.limit > 0 && Number.isFinite(budget.limit)) {
    budget.used += serializedLength;
  }
}

/**
 * Index entries of a typed array (or Buffer), produced lazily: the same entries
 * as `Object.entries`, but the output budget stops the loop before a large
 * array is materialised.
 */
function* typedArrayEntries(view: ArrayLike<unknown>): Generator<[string, unknown]> {
  for (let i = 0; i < view.length; i += 1) yield [String(i), view[i]];
}

function sanitizeValue(
  value: unknown,
  ancestors: WeakSet<object>,
  sensitiveSet: Set<string>,
  strOpts: SanitizeStringOptions,
  budget: TreeBudget,
  depth: number
): unknown {
  if (value === null || value === undefined) {
    consumeScalarBudget(4, budget);
    return value;
  }

  if (typeof value === "string") {
    return consumeStringBudget(sanitizeString(value, strOpts), budget, strOpts.stripHtmlTags);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    consumeScalarBudget(String(value).length, budget);
    return value;
  }

  if (typeof value === "bigint") {
    return consumeStringBudget(value.toString(), budget);
  }

  if (typeof value === "function") {
    return consumeStringBudget("[Function]", budget);
  }

  if (typeof value === "symbol") {
    return consumeStringBudget(value.toString(), budget);
  }

  if (typeof value !== "object") {
    return consumeStringBudget(
      sanitizeString(String(value), strOpts),
      budget,
      strOpts.stripHtmlTags
    );
  }

  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    return consumeStringBudget(iso, budget);
  }

  if (value instanceof RegExp) {
    // The source is page data like any other string.
    return consumeStringBudget(
      sanitizeString(value.toString(), strOpts),
      budget,
      strOpts.stripHtmlTags
    );
  }

  if (ancestors.has(value)) {
    return consumeStringBudget("[Circular]", budget);
  }

  if (depth >= budget.maxDepth) {
    return consumeStringBudget("[MaxDepth]", budget);
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value) || value instanceof Set) {
      const sourceArr = Array.isArray(value) ? value : Array.from(value);
      const maxLen =
        budget.maxArrayLength >= 0 && Number.isFinite(budget.maxArrayLength)
          ? Math.min(sourceArr.length, budget.maxArrayLength)
          : sourceArr.length;

      consumeScalarBudget(2, budget);
      const out: unknown[] = [];
      for (let i = 0; i < maxLen; i += 1) {
        const commaCost = i > 0 ? 1 : 0;
        if (
          budget.limit > 0 &&
          Number.isFinite(budget.limit) &&
          budget.used + commaCost + 2 > budget.limit
        ) {
          break;
        }
        if (commaCost > 0) {
          consumeScalarBudget(1, budget);
        }
        out.push(
          sanitizeValue(sourceArr[i], ancestors, sensitiveSet, strOpts, budget, depth + 1)
        );
      }
      return out;
    }

    const entries: Iterable<[string, unknown]> =
      ArrayBuffer.isView(value) && !(value instanceof DataView)
        ? typedArrayEntries(value as unknown as ArrayLike<unknown>)
        : value instanceof Map
        ? Array.from(value.entries()).map(([k, v]) => [String(k), v])
        : value instanceof Error
          ? [
              ["name", value.name],
              ["message", value.message],
              ...(Object.entries(value) as Array<[string, unknown]>)
            ]
          : Object.entries(value);

    consumeScalarBudget(2, budget);
    const out: Record<string, unknown> = {};
    let written = 0;
    for (const [key, entryVal] of entries) {
      const keyCost = key.length + 3 + (written > 0 ? 1 : 0);
      if (
        budget.limit > 0 &&
        Number.isFinite(budget.limit) &&
        budget.used + keyCost + 2 > budget.limit
      ) {
        break;
      }
      consumeScalarBudget(keyCost, budget);

      // Keys are page data too: markup in them is scrubbed like in values.
      const outKey = strOpts.stripHtmlTags && /[<\]]/.test(key) ? scrubMarkup(key) : key;
      if (isSensitiveKey(key, sensitiveSet)) {
        setOwnProperty(out, outKey, consumeStringBudget(strOpts.safePlaceholder, budget));
      } else {
        setOwnProperty(
          out,
          outKey,
          sanitizeValue(
            entryVal,
            ancestors,
            sensitiveSet,
            strOpts,
            budget,
            depth + 1
          )
        );
      }
      written += 1;
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Sanitizes tool outputs, error messages, and audit entries:
 * - Tokenized sensitive key redaction (`password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`, `creditCard`, `ssn`, plus `redactKeys`) without false positives on words like `secretary` or `tokenizer`
 * - Value-level secret redaction (JWT `eyJ...`, `Bearer ...`, `sk-...`, Stripe `sk_live_...`/`rk_test_...`, Slack `xoxb-...`, Google `AIza...`, `ghp_...`, `github_pat_...`, `AKIA...`, URL basic-auth credentials, PEM private keys)
 * - Best-effort HTML scrubbing (`stripHtmlTags`): removes HTML comments, `<script>`, `<style>`, `<noscript>`, `<template>`, `<iframe>`, `<frame(set)>`, `<object>`, `<embed>`, `<applet>`, `<link>`, `<meta>`, `<base>`, inline `on*=` event-handler attributes, and `javascript:` / `vbscript:` / `data:text/html` URLs in attributes and Markdown links. This is NOT a full HTML sanitizer — use a dedicated sanitizer (e.g. DOMPurify) before rendering tool output as HTML.
 * - Strips invisible Unicode prompt-injection chars
 * - Enforces `maxOutputChars`, `maxDepth`, `maxArrayLength`, and total serialized character budget (`maxTotalChars`)
 * - Safely breaks circular object references
 */
export function sanitizeAgentOutput(
  value: unknown,
  options: SanitizeOptions = {}
): unknown {
  const sensitiveSet = new Set(DEFAULT_SENSITIVE_PATTERNS);
  if (Array.isArray(options.redactKeys)) {
    for (const key of options.redactKeys) {
      const normalized = normalizeKey(key).compact;
      if (normalized) {
        sensitiveSet.add(normalized);
      }
      sensitiveSet.add(key.toLowerCase());
    }
  }

  const placeholder = options.redactedPlaceholder ?? DEFAULT_REDACTED_PLACEHOLDER;
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const strOpts: SanitizeStringOptions = {
    maxOutputChars,
    stripHtmlTags: options.stripHtmlTags ?? true,
    stripInvisibleUnicode: options.stripInvisibleUnicode ?? true,
    redactSecrets: options.redactSecrets ?? true,
    placeholder,
    safePlaceholder:
      (options.stripHtmlTags ?? true) && placeholder !== DEFAULT_REDACTED_PLACEHOLDER
        ? scrubMarkup(placeholder)
        : placeholder
  };

  const budget: TreeBudget = {
    used: 0,
    limit: options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH
  };

  return sanitizeValue(value, new WeakSet<object>(), sensitiveSet, strOpts, budget, 0);
}
