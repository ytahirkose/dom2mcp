import { MAX_REDACT_SCRUB_PASSES, scrubTagAttributes, stripHtml } from "./html";
import { stripInvisible } from "./invisible";
import { redactStringSecrets } from "./secrets";
import { dropTrailingLt, truncate } from "./truncate";

export interface SanitizeStringOptions {
  /** `placeholder` with its markup scrubbed (used where it replaces a whole value). */
  safePlaceholder: string;
  maxOutputChars: number;
  stripHtmlTags: boolean;
  stripInvisibleUnicode: boolean;
  redactSecrets: boolean;
  placeholder: string;
}

export function sanitizeString(raw: string, opts: SanitizeStringOptions): string {
  let text = raw;
  // Strip invisible Unicode BEFORE HTML/URL scrubbing. Stripping it afterwards would
  // reassemble payloads that were split by zero-width characters, e.g.
  // `<scr\u200Bipt>` -> `<script>` or `java\u200Bscript:` -> `javascript:`.
  if (opts.stripInvisibleUnicode) {
    text = stripInvisible(text);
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
export function scrubMarkup(text: string): string {
  return scrubTagAttributes(stripHtml(text));
}
