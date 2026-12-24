import type { SanitizeOptions } from "../../types";
import { resolveSettings, sanitizeValue } from "./tree";

/**
 * Sanitizes tool outputs, error messages, and audit entries:
 * - Tokenized sensitive key redaction (`password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`, `creditCard`, `ssn`, plus `redactKeys`) without false positives on words like `secretary` or `tokenizer`
 * - Value-level secret redaction (JWT `eyJ...`, `Bearer ...`, `sk-...`, Stripe `sk_live_...`/`rk_test_...`, Slack `xoxb-...`, Google `AIza...`, `ghp_...`, `github_pat_...`, `AKIA...`, URL basic-auth credentials, PEM private keys)
 * - Best-effort HTML scrubbing (`stripHtmlTags`): removes HTML comments, `<script>`, `<style>`, `<noscript>`, `<template>`, `<iframe>`, `<frame(set)>`, `<object>`, `<embed>`, `<applet>`, `<link>`, `<meta>`, `<base>`, inline `on*=` event-handler attributes, and `javascript:` / `vbscript:` / `data:text/html` URLs in attributes and Markdown links. This is NOT a full HTML sanitizer — use a dedicated sanitizer (e.g. DOMPurify) before rendering tool output as HTML.
 * - Strips invisible Unicode prompt-injection chars
 * - Enforces `maxOutputChars`, `maxDepth`, `maxArrayLength`, and total serialized character budget (`maxTotalChars`)
 * - Safely breaks circular object references
 */
export function sanitizeAgentOutput(value: unknown, options: SanitizeOptions = {}): unknown {
  const settings = resolveSettings(options);
  return sanitizeValue(value, new WeakSet(), settings, { used: 0, ...settings.limits }, 0);
}

export { type PromptArgs, sanitizeArgsForPrompt } from "./prompt";
export { redactAndScrub } from "./text";
