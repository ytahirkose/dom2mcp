import type { JsonSchemaObject } from "../../types";
import { markHtmlPattern } from "../schema";
import { setOwnProperty } from "../shared/objects";
import type { FormControlElement } from "./controls";
import { collectNamedGroups, inputType, isSelectElement, isTextAreaElement } from "./controls";

const MAX_PATTERN_LENGTH = 256;

function parseFiniteNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function parseNonNegativeInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : undefined;
}

/** Text of the control's labels, without the text of controls nested in them (options, typed text). */
function getLabelText(el: FormControlElement): string | undefined {
  for (const label of el.labels ?? []) {
    const copy = label.cloneNode(true) as HTMLElement;
    for (const nested of copy.querySelectorAll(
      "select, textarea, button, datalist, script, style"
    )) {
      nested.remove();
    }
    const text = copy.textContent?.trim();
    if (text) return text;
  }
  return undefined;
}

function getControlDescription(el: FormControlElement): string | undefined {
  const paramDesc = el.getAttribute("toolparamdescription")?.trim();
  if (paramDesc) return paramDesc;
  const labelText = getLabelText(el);
  if (labelText) return labelText;
  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) return ariaLabel;
  const placeholder = el.getAttribute("placeholder")?.trim();
  if (placeholder) return placeholder;
  return undefined;
}

function getControlTitle(el: FormControlElement): string | undefined {
  const title = el.getAttribute("toolparamtitle")?.trim();
  return title || undefined;
}

function getSelectOptionValues(select: HTMLSelectElement, skipEmptyRequired: boolean): string[] {
  const values: string[] = [];
  const options = Array.from(select.options);
  for (const opt of options) {
    if (opt.disabled) continue;
    const val = opt.hasAttribute("value") ? opt.value : (opt.textContent?.trim() ?? "");
    if (skipEmptyRequired && val === "" && options.length > 1) {
      continue;
    }
    values.push(val);
  }
  return Array.from(new Set(values));
}

function buildFieldSchema(controls: FormControlElement[]): {
  schema: JsonSchemaObject;
  required: boolean;
} {
  const first = controls[0]!;
  const description = controls.map((c) => getControlDescription(c)).find((d) => d !== undefined);
  const title = controls.map(getControlTitle).find((t) => t !== undefined);
  const isRequired = controls.some((c) => c.required || c.hasAttribute("required"));

  const applyMeta = (schema: JsonSchemaObject): JsonSchemaObject => {
    if (title) schema.title = title;
    if (description) schema.description = description;
    return schema;
  };

  // Radio group
  if (controls.every((c) => inputType(c) === "radio")) {
    const options = Array.from(new Set(controls.map((c) => (c as HTMLInputElement).value)));
    return {
      schema: applyMeta({
        type: "string",
        ...(options.length > 0 ? { enum: options } : {})
      }),
      required: isRequired
    };
  }

  // Checkbox group (multiple checkboxes sharing a name)
  if (controls.length > 1 && controls.every((c) => inputType(c) === "checkbox")) {
    const options = Array.from(new Set(controls.map((c) => (c as HTMLInputElement).value)));
    const items: JsonSchemaObject = {
      type: "string",
      ...(options.length > 0 ? { enum: options } : {})
    };
    return {
      schema: applyMeta({
        type: "array",
        items,
        ...(isRequired ? { minItems: 1 } : {})
      }),
      required: isRequired
    };
  }

  // Single checkbox
  if (inputType(first) === "checkbox") {
    return {
      schema: applyMeta({ type: "boolean" }),
      required: isRequired
    };
  }

  // <select>
  if (isSelectElement(first)) {
    const options = getSelectOptionValues(first, isRequired);
    if (first.multiple) {
      return {
        schema: applyMeta({
          type: "array",
          items: {
            type: "string",
            ...(options.length > 0 ? { enum: options } : {})
          },
          ...(isRequired ? { minItems: 1 } : {})
        }),
        required: isRequired
      };
    }
    return {
      schema: applyMeta({
        type: "string",
        ...(options.length > 0 ? { enum: options } : {})
      }),
      required: isRequired
    };
  }

  // <textarea>
  if (isTextAreaElement(first)) {
    const schema: JsonSchemaObject = { type: "string" };
    const minLength = parseNonNegativeInt(first.getAttribute("minlength"));
    const maxLength = parseNonNegativeInt(first.getAttribute("maxlength"));
    if (minLength !== undefined) schema.minLength = minLength;
    else if (isRequired) schema.minLength = 1;
    if (maxLength !== undefined) schema.maxLength = maxLength;
    return { schema: applyMeta(schema), required: isRequired };
  }

  // <input> (number, range, text, email, url, date, etc.)
  const type = inputType(first);
  if (type === "number" || type === "range") {
    const schema: JsonSchemaObject = { type: "number" };
    const min = parseFiniteNumber(first.getAttribute("min"));
    const max = parseFiniteNumber(first.getAttribute("max"));
    if (min !== undefined) schema.minimum = min;
    if (max !== undefined) schema.maximum = max;
    return { schema: applyMeta(schema), required: isRequired };
  }

  const schema: JsonSchemaObject = { type: "string" };
  if (type === "email") schema.format = "email";
  else if (type === "url") schema.format = "uri";
  else if (type === "date") schema.format = "date";

  const minLength = parseNonNegativeInt(first.getAttribute("minlength"));
  const maxLength = parseNonNegativeInt(first.getAttribute("maxlength"));
  if (minLength !== undefined) schema.minLength = minLength;
  else if (isRequired) schema.minLength = 1;
  if (maxLength !== undefined) schema.maxLength = maxLength;

  const pattern = toJsonSchemaPattern(first.getAttribute("pattern"));
  if (pattern !== undefined) {
    schema.pattern = pattern;
    // validateArgs then matches it per code point, as the browser does.
    markHtmlPattern(schema);
  }

  return { schema: applyMeta(schema), required: isRequired };
}

/**
 * HTML `pattern` must match the WHOLE value (`^(?:pattern)$`, compiled with the `v`
 * flag), while JSON Schema `pattern` is unanchored. Anchors the pattern so the
 * advertised schema matches what the browser enforces, and drops patterns the
 * browser itself would ignore (invalid regex).
 */
function toJsonSchemaPattern(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const anchored = `^(?:${raw})$`;
  // The length limit applies to the advertised (anchored) pattern, so a pattern
  // that `validateArgs` would refuse is never advertised.
  if (anchored.length > MAX_PATTERN_LENGTH) return undefined;
  try {
    // Browsers compile `pattern` with the `v` flag; only engines without `v`
    // (e.g. Node 18) fall back to `u`. A pattern invalid under `v` is ignored
    // by the browser, so it is dropped here too.
    new RegExp(anchored, supportsUnicodeSetsFlag() ? "v" : "u");
    // validateArgs runs it with `u`. Syntax that only exists with `v` (set
    // operations, nested classes, `\q{}`, string properties) would make every
    // call fail, so such patterns are not advertised; the browser still checks
    // them when the form is submitted.
    new RegExp(anchored, "u");
    // Valid under both, but read differently: with `v`, `[`, `&&` and `--` inside
    // a class are a nested class, an intersection and a subtraction (`[\w&&\d]` is
    // digits only); with `u` they are literal characters.
    if (hasClassSetSyntax(raw)) return undefined;
    return anchored;
  } catch {
    return undefined;
  }
}

/** Whether a character class contains an unescaped `[`, `&&` or `--`. */
function hasClassSetSyntax(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (!inClass) {
      if (ch === "[") inClass = true;
      continue;
    }
    if (ch === "]") inClass = false;
    else if (ch === "[") return true;
    else if ((ch === "&" || ch === "-") && pattern[i + 1] === ch) return true;
  }
  return false;
}

let unicodeSetsFlagSupported: boolean | undefined;

function supportsUnicodeSetsFlag(): boolean {
  if (unicodeSetsFlagSupported === undefined) {
    try {
      // Built at run time on purpose: a `/v` literal is a syntax error for the whole bundle in
      // browsers without the flag.
      new RegExp("", "v");
      unicodeSetsFlagSupported = true;
    } catch {
      unicodeSetsFlagSupported = false;
    }
  }
  return unicodeSetsFlagSupported;
}

export function deriveFormSchema(form: HTMLFormElement): JsonSchemaObject {
  const properties: Record<string, JsonSchemaObject> = {};
  const required: string[] = [];

  for (const [name, controls] of collectNamedGroups(form)) {
    const field = buildFieldSchema(controls);
    setOwnProperty(properties as Record<string, unknown>, name, field.schema);
    if (field.required) {
      required.push(name);
    }
  }

  return {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {})
  };
}
