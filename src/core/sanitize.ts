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

// Matches any remaining start tag so its attributes can be scrubbed (including slash-separated `<svg/onload=...>` and quoted `<`/`>` inside attribute values).
const EVENT_HANDLER_NAME_RE = /^on[a-z0-9_-]*$/i;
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
  `(\\]\\(\\s*)(?:<\\s*${MARKDOWN_SCRIPT_SCHEME}[^>]*>|${MARKDOWN_SCRIPT_SCHEME}(?:[^()\\s]|\\([^()\\s]*\\))*)`,
  "gi"
);
// Any inline Markdown link/image destination: `](<dest>)` or `](dest)` with one level of
// balanced parentheses. CommonMark decodes HTML entities inside destinations, so the
// destination is re-checked with `isScriptUrl()` (which decodes entities) below.
const MARKDOWN_INLINE_DEST_RE = /(\]\(\s*)(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))+)/g;
// Markdown link reference definitions: `[label]: destination`, also inside block
// quotes and list items (`> [x]: ...`, `- [x]: ...`). Markers and whitespace
// alternate, so the prefix is unambiguous (no backtracking blow-up).
const MARKDOWN_REF_DEF_RE =
  /^((?:[ \t]*(?:>|[-+*]|\d{1,9}[.)]))*[ \t]*\[[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?)(<[^>\n]*>|\S+)/gm;
// CommonMark autolinks: `<scheme:...>`.
const MARKDOWN_AUTOLINK_RE = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/g;
const SCRIPT_URL_SCHEME_RE =
  /^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i;
const UNSAFE_URL_PLACEHOLDER = "#blocked";

// Matches zero-width characters, bidirectional overrides, formatting chars, BOM, and Unicode tag smuggling blocks.
const INVISIBLE_UNICODE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

// Value-level secret detectors applied before truncation.
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
// Starts only at the beginning of a run of base64url characters (a `\b` start
// retried at every `-` made "eyJ-eyJ-..." quadratic).
const JWT_TOKEN_RE =
  /(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,})\b/g;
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
  return text
    .replace(URL_BASIC_AUTH_RE, (_match, protocol: string) => `${protocol}${placeholder}@`)
    .replace(PEM_PRIVATE_KEY_RE, literal)
    .replace(JWT_TOKEN_RE, (_match, before: string) => `${before}${placeholder}`)
    .replace(BEARER_TOKEN_RE, literal)
    .replace(STRIPE_KEY_RE, literal)
    .replace(OPENAI_KEY_RE, literal)
    .replace(SLACK_TOKEN_RE, literal)
    .replace(GOOGLE_API_KEY_RE, literal)
    .replace(GITHUB_PAT_RE, literal)
    .replace(GITHUB_CLASSIC_TOKEN_RE, literal)
    .replace(AWS_ACCESS_KEY_RE, literal);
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
 * such as `<xmp>` / `<textarea>` early and smuggle in a tag. A tag that is not
 * closed before the end of the text is left as is (browsers drop it).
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
        tag += sep + ">";
        i += 1;
        closed = true;
        break;
      }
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
          eqAndValue = eq + quote + value.replace(/</g, "&lt;").replace(/>/g, "&gt;") + quote;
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
      if (EVENT_HANDLER_NAME_RE.test(attrName)) continue;
      if (
        value !== undefined &&
        URL_ATTR_NAMES.has(attrName.toLowerCase()) &&
        isScriptUrlList(attrName, value)
      ) {
        tag += `${sep}${attrName}${wsAfterName}="${UNSAFE_URL_PLACEHOLDER}"`;
        continue;
      }
      tag += sep + attrName + (value === undefined ? "" : wsAfterName + eqAndValue);
    }
    if (!closed) break; // unterminated tag: leave the rest unchanged
    out += text.slice(from, lt) + tag;
    from = i;
    lt = text.indexOf("<", i);
  }
  return from === 0 ? text : out + text.slice(from);
}

/** SVG animation `values` is a `;`-separated list; every entry can become the href. */
function isScriptUrlList(attrName: string, value: string): boolean {
  if (attrName.toLowerCase() === "values") return value.split(";").some((part) => isScriptUrl(part));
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

function stripHtml(raw: string): string {
  let text = removeHtmlComments(raw);
  let previous: string;
  let passes = 0;
  // Repeat until stable so nested/obfuscated constructs (e.g. "<scr<script>ipt>") cannot reassemble.
  do {
    previous = text;
    text = removeDangerousTags(text);
    passes += 1;
  } while (text !== previous && passes < MAX_TAG_REMOVAL_PASSES);
  if (text !== previous) {
    // Still reassembling after many passes (adversarial nesting): neutralise every tag.
    text = text.replace(/</g, "&lt;");
  }
  text = scrubTagAttributes(text);
  text = text.replace(MARKDOWN_SCRIPT_LINK_RE, `$1${UNSAFE_URL_PLACEHOLDER}`);
  const blockScriptDestination = (match: string, prefix: string, dest: string): string => {
    const inner = dest.startsWith("<") && dest.endsWith(">") ? dest.slice(1, -1) : dest;
    return isScriptUrl(inner) ? `${prefix}${UNSAFE_URL_PLACEHOLDER}` : match;
  };
  text = text.replace(MARKDOWN_INLINE_DEST_RE, blockScriptDestination);
  text = text.replace(MARKDOWN_REF_DEF_RE, blockScriptDestination);
  return text.replace(MARKDOWN_AUTOLINK_RE, (match: string, url: string) =>
    isScriptUrl(url) ? `<${UNSAFE_URL_PLACEHOLDER}>` : match
  );
}

function sanitizeString(raw: string, opts: SanitizeStringOptions): string {
  let text = raw;
  // Strip invisible Unicode BEFORE HTML/URL scrubbing. Stripping it afterwards would
  // reassemble payloads that were split by zero-width characters, e.g.
  // `<scr\u200Bipt>` -> `<script>` or `java\u200Bscript:` -> `javascript:`.
  if (opts.stripInvisibleUnicode) {
    text = text.replace(INVISIBLE_UNICODE_RE, "");
  }
  if (opts.stripHtmlTags) {
    text = stripHtml(text);
  }
  if (opts.redactSecrets) {
    text = redactStringSecrets(text, opts.placeholder);
  }
  if (opts.maxOutputChars > 0 && text.length > opts.maxOutputChars) {
    text = truncate(text, opts.maxOutputChars);
  }
  return text;
}

/** Cuts `text` before index `end`, never between the two halves of a surrogate pair. */
function sliceWhole(text: string, end: number): string {
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/** Shortens `text` to at most `limit` characters, with the truncation marker when it fits. */
function truncate(text: string, limit: number): string {
  if (limit < TRUNCATION_SUFFIX.length) return sliceWhole(text, limit);
  return sliceWhole(text, limit - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX;
}

function consumeStringBudget(text: string, budget: TreeBudget): string {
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
  return truncate(text, available);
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
    return consumeStringBudget(sanitizeString(value, strOpts), budget);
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
    return consumeStringBudget(sanitizeString(String(value), strOpts), budget);
  }

  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    return consumeStringBudget(iso, budget);
  }

  if (value instanceof RegExp) {
    return consumeStringBudget(value.toString(), budget);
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

      if (isSensitiveKey(key, sensitiveSet)) {
        setOwnProperty(out, key, consumeStringBudget(strOpts.placeholder, budget));
      } else {
        setOwnProperty(
          out,
          key,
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
    placeholder
  };

  const budget: TreeBudget = {
    used: 0,
    limit: options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH
  };

  return sanitizeValue(value, new WeakSet<object>(), sensitiveSet, strOpts, budget, 0);
}
