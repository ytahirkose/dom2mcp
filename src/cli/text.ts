/**
 * Removed from page-supplied text before it reaches an MCP client or a terminal:
 * C0/C1 controls (except tab and newline), soft hyphen, Arabic
 * letter mark, Hangul fillers, Mongolian vowel separator, zero-width space,
 * LRM/RLM, bidi embeddings/overrides/isolates, word joiner and invisible
 * operators, BOM, interlinear annotation characters, Unicode tag characters
 * (used for "ASCII smuggling") and the supplementary variation selectors
 * VS17-VS256 (used for "variation-selector smuggling"). ZWJ/ZWNJ and VS1-VS16
 * stay: emoji and many scripts need them.
 */
const HIDDEN_TEXT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing these characters is the point
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: each one is removed on its own
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** Cuts to `maxLength` UTF-16 units (ellipsis included) without splitting a surrogate pair. */
export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = maxLength - 1;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}\u2026`;
}

export function cleanText(text: unknown, maxLength: number, keepLineBreaks: boolean): string {
  const visible = typeof text === "string" ? text.replace(HIDDEN_TEXT_RE, "") : "";
  const out = keepLineBreaks
    ? visible.replace(/[\u2028\u2029]/g, "\n")
    : visible.replace(/[\t\n\u2028\u2029]+/g, " ");
  return truncateText(out, maxLength);
}

/** JSON for a terminal: hidden characters become `\uXXXX` escapes, so the value is unchanged. */
export function toTerminalJson(value: unknown, indent?: number): string {
  const json = JSON.stringify(value, null, indent) ?? "null";
  // Line breaks in `json` are its own indentation; the ones inside strings are already escaped.
  return json.replace(HIDDEN_TEXT_RE, (char) =>
    char
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("")
  );
}

const URL_USERINFO_RE = /(\bhttps?:\/\/)[^\s/?#"'<>]*@/gi;

/** Removes `user:password@` from the URLs in `text`: it ends up in logs and with the model. */
export function hideUrlCredentials(text: string): string {
  return text.replace(URL_USERINFO_RE, "$1");
}

export function errorMessage(error: unknown): string {
  return hideUrlCredentials(error instanceof Error ? error.message : String(error));
}

/** stderr is free for diagnostics: in stdio MCP mode stdout carries JSON-RPC only. */
export function warn(message: string): void {
  process.stderr.write(`[dom2mcp] ${hideUrlCredentials(message)}\n`);
}
