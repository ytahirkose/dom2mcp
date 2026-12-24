// Fast path: anything else cannot become a script scheme. A token that is only
// padding stays a candidate, since its scheme may follow past the cap.
// biome-ignore lint/suspicious/noControlCharactersInRegex: browsers skip these characters in URLs
export const SCRIPT_URL_FIRST_CHAR_RE: RegExp = /^[\u0000-\u0020]*(?:[jvd&\\]|$)/i;

const SCRIPT_URL_SCHEMES = [
  "javascript:",
  "vbscript:",
  "data:text/html",
  "data:image/svg+xml",
  "data:application/xhtml+xml"
];

const SCRIPT_URL_SCHEME_RE =
  /^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i;

export const UNSAFE_URL_PLACEHOLDER = "#blocked";

/**
 * For a destination cut after MARKDOWN_DEST_CHECK_CHARS: whether the part read
 * so far is, or could still become, a script URL (fail closed on padding).
 */
export function mayStartScriptUrl(head: string): boolean {
  if (isScriptUrl(head)) return true;
  const decoded = decodeEntitiesForCheck(head.replace(/&#?[0-9a-z]*$/i, ""))
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\\$/, "");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers skip these characters in URLs
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return SCRIPT_URL_SCHEMES.some((scheme) => scheme.startsWith(compact));
}

/** Named entities that can spell part of a blocked scheme (`data:text&sol;html`). */
const NAMED: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  plus: "+"
};

function decodeEntitiesForCheck(text: string): string {
  return text
    .replace(/&(colon|tab|newline|sol|plus);?/gi, (_m, name: string) => NAMED[name.toLowerCase()]!)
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

export function isScriptUrl(rawValue: string): boolean {
  const unquoted = rawValue.replace(/^["']|["']$/g, "");
  // Markdown removes backslash escapes before ASCII punctuation (`javascript\:`).
  const decoded = decodeEntitiesForCheck(unquoted).replace(/\\([!-/:-@[-`{-~])/g, "$1");
  // Browsers ignore ASCII whitespace / control chars inside the scheme.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers skip these characters in URLs
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "");
  return SCRIPT_URL_SCHEME_RE.test(compact);
}

/** SVG animation `values` is a `;`-separated list; every entry can become the href. */
export function isScriptUrlList(attrName: string, value: string): boolean {
  if (attrName.toLowerCase() === "values") {
    // Decode first: `&#59;` is a `;` for the browser.
    return decodeEntitiesForCheck(value)
      .split(";")
      .some((part) => isScriptUrl(part));
  }
  return isScriptUrl(value);
}
