import type { SanitizeOptions } from "../types";

const DEFAULT_SENSITIVE_PATTERNS = [
  "password",
  "token",
  "secret",
  "authorization",
  "cookie",
  "apikey",
  "creditcard",
  "ssn"
];

const DEFAULT_MAX_OUTPUT_CHARS = 8000;
const DEFAULT_REDACTED_PLACEHOLDER = "[REDACTED]";
const TRUNCATION_SUFFIX = "... [TRUNCATED]";

// Matches <script>...</script> and <style>...</style> blocks, plus unclosed tags.
const SCRIPT_STYLE_BLOCK_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(script|style)\b[^>]*>/gi;

// Matches zero-width characters, bidirectional overrides, formatting chars, BOM, and Unicode tag smuggling blocks.
const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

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
  for (const pattern of sensitiveSet) {
    if (pattern.length >= 4 && compact.includes(pattern)) {
      // Avoid redacting benign plural counts like "maxTokens" unless exact/singular token
      if (pattern === "token" && compact.endsWith("tokens") && !words.includes("token")) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function sanitizeString(
  raw: string,
  opts: Required<Pick<SanitizeOptions, "maxOutputChars" | "stripHtmlTags" | "stripInvisibleUnicode">>
): string {
  let text = raw;
  if (opts.stripHtmlTags) {
    text = text.replace(SCRIPT_STYLE_BLOCK_RE, "");
  }
  if (opts.stripInvisibleUnicode) {
    text = text.replace(INVISIBLE_UNICODE_RE, "");
  }
  if (opts.maxOutputChars > 0 && text.length > opts.maxOutputChars) {
    const sliceLimit = Math.max(0, opts.maxOutputChars - TRUNCATION_SUFFIX.length);
    text = text.slice(0, sliceLimit) + TRUNCATION_SUFFIX;
  }
  return text;
}

function sanitizeValue(
  value: unknown,
  ancestors: WeakSet<object>,
  sensitiveSet: Set<string>,
  placeholder: string,
  strOpts: Required<Pick<SanitizeOptions, "maxOutputChars" | "stripHtmlTags" | "stripInvisibleUnicode">>
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return sanitizeString(value, strOpts);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "function") {
    return "[Function]";
  }

  if (typeof value === "symbol") {
    return value.toString();
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }

  if (value instanceof RegExp) {
    return value.toString();
  }

  if (ancestors.has(value)) {
    return "[Circular]";
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        sanitizeValue(item, ancestors, sensitiveSet, placeholder, strOpts)
      );
    }

    if (value instanceof Set) {
      return Array.from(value).map((item) =>
        sanitizeValue(item, ancestors, sensitiveSet, placeholder, strOpts)
      );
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

    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of entries) {
      if (isSensitiveKey(key, sensitiveSet)) {
        out[key] = placeholder;
      } else {
        out[key] = sanitizeValue(entryVal, ancestors, sensitiveSet, placeholder, strOpts);
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Sanitizes tool outputs before returning them to AI agents or audit logs:
 * - Redacts sensitive fields (`password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`, `creditCard`, `ssn`, plus custom keys)
 * - Strips `<script>` / `<style>` tags and invisible Unicode prompt-injection characters
 * - Truncates oversized strings to `maxOutputChars`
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
  const strOpts = {
    maxOutputChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    stripHtmlTags: options.stripHtmlTags ?? true,
    stripInvisibleUnicode: options.stripInvisibleUnicode ?? true
  };

  return sanitizeValue(value, new WeakSet<object>(), sensitiveSet, placeholder, strOpts);
}
