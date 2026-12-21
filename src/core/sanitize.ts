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

// Matches HTML comments <!--...-->
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

// Matches active-content blocks (<script>, <style>, <noscript>, <template>, <iframe>,
// <frame>, <frameset>, <object>, <embed>, <applet>) plus stray opening/closing tags and
// void tags that can load resources or alter navigation (<link>, <meta>, <base>).
const DANGEROUS_TAG_BLOCK_RE =
  /<(script|style|noscript|template|iframe|frame|frameset|object|embed|applet)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(script|style|noscript|template|iframe|frame|frameset|object|embed|applet|link|meta|base)\b[^>]*>/gi;

// Matches any remaining start tag so its attributes can be scrubbed (including slash-separated `<svg/onload=...>` and quoted `<`/`>` inside attribute values).
const START_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[\s/](?:"[^"]*"|'[^']*'|[^<>"'])*)?)(\/?)>/g;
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
  "srcdoc"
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
// Markdown link reference definitions: `[label]: destination`.
const MARKDOWN_REF_DEF_RE = /^( {0,3}\[[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?)(<[^>\n]*>|\S+)/gm;
const SCRIPT_URL_SCHEME_RE =
  /^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i;
const UNSAFE_URL_PLACEHOLDER = "#blocked";

// Matches zero-width characters, bidirectional overrides, formatting chars, BOM, and Unicode tag smuggling blocks.
const INVISIBLE_UNICODE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

// Value-level secret detectors applied before truncation.
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/g;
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

  // Match multi-word combinations (e.g. "user_api_key" -> "apikey", "userCreditCard" -> "creditcard")
  for (let start = 0; start < words.length; start += 1) {
    let joined = words[start]!;
    for (let end = start + 1; end < words.length; end += 1) {
      joined += words[end]!;
      if (sensitiveSet.has(joined)) {
        return true;
      }
    }
  }

  return false;
}

function redactStringSecrets(text: string, placeholder: string): string {
  return text
    .replace(URL_BASIC_AUTH_RE, (_match, protocol: string) => `${protocol}${placeholder}@`)
    .replace(PEM_PRIVATE_KEY_RE, placeholder)
    .replace(JWT_TOKEN_RE, placeholder)
    .replace(BEARER_TOKEN_RE, placeholder)
    .replace(STRIPE_KEY_RE, placeholder)
    .replace(OPENAI_KEY_RE, placeholder)
    .replace(SLACK_TOKEN_RE, placeholder)
    .replace(GOOGLE_API_KEY_RE, placeholder)
    .replace(GITHUB_PAT_RE, placeholder)
    .replace(GITHUB_CLASSIC_TOKEN_RE, placeholder)
    .replace(AWS_ACCESS_KEY_RE, placeholder);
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
  const decoded = decodeNumericEntitiesForCheck(unquoted);
  // Browsers ignore ASCII whitespace / control chars inside the scheme.
  // eslint-disable-next-line no-control-regex
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "");
  return SCRIPT_URL_SCHEME_RE.test(compact);
}

function scrubTagAttributes(text: string): string {
  return text.replace(
    START_TAG_RE,
    (match, tagName: string, attrs: string | undefined, selfClose: string) => {
      if (!attrs) return match;
      let cleaned = "";
      let i = 0;
      const len = attrs.length;

      while (i < len) {
        const sepStart = i;
        while (i < len && /[\s/]/.test(attrs[i]!)) {
          i += 1;
        }
        const sep = attrs.slice(sepStart, i);
        if (i >= len) {
          cleaned += sep;
          break;
        }

        const nameStart = i;
        while (i < len && !/[\s=/>]/.test(attrs[i]!)) {
          i += 1;
        }
        const attrName = attrs.slice(nameStart, i);
        if (!attrName) {
          cleaned += sep + attrs[i]!;
          i += 1;
          continue;
        }

        const wsAfterNameStart = i;
        while (i < len && /\s/.test(attrs[i]!)) {
          i += 1;
        }
        const wsAfterName = attrs.slice(wsAfterNameStart, i);

        let eqAndValue = "";
        let rawValue: string | undefined;
        if (i < len && attrs[i] === "=") {
          const eqStart = i;
          i += 1;
          while (i < len && /\s/.test(attrs[i]!)) {
            i += 1;
          }
          const eqPrefix = attrs.slice(eqStart, i);
          if (i < len && (attrs[i] === '"' || attrs[i] === "'")) {
            const quote = attrs[i]!;
            const valStart = i;
            i += 1;
            while (i < len && attrs[i] !== quote) {
              i += 1;
            }
            if (i < len) {
              i += 1;
            }
            rawValue = attrs.slice(valStart, i);
          } else {
            const valStart = i;
            while (i < len && !/\s/.test(attrs[i]!)) {
              i += 1;
            }
            rawValue = attrs.slice(valStart, i);
          }
          eqAndValue = eqPrefix + rawValue;
        }

        if (EVENT_HANDLER_NAME_RE.test(attrName)) {
          continue;
        }

        if (
          rawValue !== undefined &&
          URL_ATTR_NAMES.has(attrName.toLowerCase()) &&
          isScriptUrl(rawValue)
        ) {
          cleaned += `${sep}${attrName}${wsAfterName}="${UNSAFE_URL_PLACEHOLDER}"`;
        } else {
          cleaned += `${sep}${attrName}${wsAfterName}${eqAndValue}`;
        }
      }

      return `<${tagName}${cleaned}${selfClose}>`;
    }
  );
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function stripHtml(raw: string): string {
  let text = raw.replace(HTML_COMMENT_RE, "");
  let previous: string;
  // Repeat until stable so nested/obfuscated constructs (e.g. "<scr<script>ipt>") cannot reassemble.
  do {
    previous = text;
    text = text.replace(DANGEROUS_TAG_BLOCK_RE, "");
  } while (text !== previous);
  text = scrubTagAttributes(text);
  text = text.replace(MARKDOWN_SCRIPT_LINK_RE, `$1${UNSAFE_URL_PLACEHOLDER}`);
  const blockScriptDestination = (match: string, prefix: string, dest: string): string => {
    const inner = dest.startsWith("<") && dest.endsWith(">") ? dest.slice(1, -1) : dest;
    return isScriptUrl(inner) ? `${prefix}${UNSAFE_URL_PLACEHOLDER}` : match;
  };
  text = text.replace(MARKDOWN_INLINE_DEST_RE, blockScriptDestination);
  return text.replace(MARKDOWN_REF_DEF_RE, blockScriptDestination);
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
    const sliceLimit = Math.max(0, opts.maxOutputChars - TRUNCATION_SUFFIX.length);
    text = text.slice(0, sliceLimit) + TRUNCATION_SUFFIX;
  }
  return text;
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
  if (available >= TRUNCATION_SUFFIX.length) {
    return text.slice(0, available - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX;
  }
  return text.slice(0, available);
}

function consumeScalarBudget(serializedLength: number, budget: TreeBudget): void {
  if (budget.limit > 0 && Number.isFinite(budget.limit)) {
    budget.used += serializedLength;
  }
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

    const entries: Array<[string, unknown]> =
      value instanceof Map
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
