import { getDefaultBridge, type AgentBridge } from "./bridge";
import type { ConfirmPolicy, JsonSchemaObject } from "../types";

const TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_PATTERN_LENGTH = 256;
const SKIPPED_INPUT_TYPES = new Set([
  "hidden",
  "submit",
  "button",
  "reset",
  "image",
  "file"
]);

type FormControlElement = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/**
 * Options for `scanDeclarativeTools`.
 */
export interface ScanDeclarativeToolsOptions {
  /** DOM root to scan for `<form toolname="..." tooldescription="...">` (default: `document`). */
  root?: ParentNode;
  /** Target `AgentBridge` instance (default: `getDefaultBridge()`). */
  bridge?: AgentBridge;
  /**
   * Skip forms whose `toolname` is already registered on the bridge so imperative
   * React `useAgentAction` registrations are never overwritten (default: `true`).
   */
  skipExisting?: boolean;
  /** Optional confirmation policy applied to discovered form tools. */
  confirm?: ConfirmPolicy;
  /**
   * When `false` (default), forms without `toolautosubmit` are populated and their
   * submit button is focused without dispatching `submit`. Set `true` to submit
   * discovered forms even when `toolautosubmit` is absent.
   */
  submitWithoutAutoSubmit?: boolean;
}

/**
 * Result returned by a declarative form tool invocation.
 */
export interface DeclarativeFormToolResult {
  toolName: string;
  submitted: boolean;
  values: Record<string, unknown>;
  defaultPrevented?: boolean;
  /**
   * Why the form was not submitted: `toolautosubmit_not_set` (values were filled
   * in, the human must submit) or `validation_failed` (the browser's constraint
   * validation blocked `requestSubmit()`; no `submit` event fired).
   */
  reason?: "toolautosubmit_not_set" | "validation_failed";
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function isFormControl(el: Element): el is FormControlElement {
  const tag = el.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function isInputElement(el: FormControlElement): el is HTMLInputElement {
  return el.tagName.toLowerCase() === "input";
}

function isSelectElement(el: FormControlElement): el is HTMLSelectElement {
  return el.tagName.toLowerCase() === "select";
}

function isTextAreaElement(el: FormControlElement): el is HTMLTextAreaElement {
  return el.tagName.toLowerCase() === "textarea";
}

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

function getLabelText(form: HTMLFormElement, el: FormControlElement): string | undefined {
  if (el.id) {
    const labels = form.querySelectorAll("label[for]");
    for (const label of labels) {
      if (label.getAttribute("for") === el.id) {
        const text = label.textContent?.trim();
        if (text) return text;
      }
    }
  }
  const wrapping = el.closest?.("label");
  const wrapText = wrapping?.textContent?.trim();
  if (wrapText) return wrapText;
  return undefined;
}

function getControlDescription(
  form: HTMLFormElement,
  el: FormControlElement
): string | undefined {
  const paramDesc = el.getAttribute("toolparamdescription")?.trim();
  if (paramDesc) return paramDesc;
  const labelText = getLabelText(form, el);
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

function collectNamedGroups(form: HTMLFormElement): Map<string, FormControlElement[]> {
  const groups = new Map<string, FormControlElement[]>();
  const rawElements = form.elements
    ? Array.from(form.elements)
    : Array.from(form.querySelectorAll("input, textarea, select"));

  for (const node of rawElements) {
    if (!isFormControl(node)) continue;
    if (node.disabled) continue;
    const name = node.getAttribute("name")?.trim() ?? "";
    if (!name) continue;
    if (isInputElement(node)) {
      const inputType = (node.getAttribute("type") ?? node.type ?? "text").toLowerCase();
      if (SKIPPED_INPUT_TYPES.has(inputType)) continue;
    }
    const list = groups.get(name);
    if (list) {
      list.push(node);
    } else {
      groups.set(name, [node]);
    }
  }

  return groups;
}

function buildFieldSchema(
  form: HTMLFormElement,
  controls: FormControlElement[]
): { schema: JsonSchemaObject; required: boolean } {
  const first = controls[0]!;
  const description =
    controls.map((c) => getControlDescription(form, c)).find((d) => d !== undefined);
  const title = controls.map(getControlTitle).find((t) => t !== undefined);
  const isRequired = controls.some((c) => c.required || c.hasAttribute("required"));

  const applyMeta = (schema: JsonSchemaObject): JsonSchemaObject => {
    if (title) schema.title = title;
    if (description) schema.description = description;
    return schema;
  };

  // Radio group
  if (
    controls.every(
      (c) => isInputElement(c) && (c.getAttribute("type") ?? c.type).toLowerCase() === "radio"
    )
  ) {
    const options = Array.from(
      new Set(controls.map((c) => (c as HTMLInputElement).value))
    );
    return {
      schema: applyMeta({
        type: "string",
        ...(options.length > 0 ? { enum: options } : {})
      }),
      required: isRequired
    };
  }

  // Checkbox group (multiple checkboxes sharing a name)
  if (
    controls.length > 1 &&
    controls.every(
      (c) => isInputElement(c) && (c.getAttribute("type") ?? c.type).toLowerCase() === "checkbox"
    )
  ) {
    const options = Array.from(
      new Set(controls.map((c) => (c as HTMLInputElement).value))
    );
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
  if (
    controls.length === 1 &&
    isInputElement(first) &&
    (first.getAttribute("type") ?? first.type).toLowerCase() === "checkbox"
  ) {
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
  const inputType = (first.getAttribute("type") ?? first.type ?? "text").toLowerCase();
  if (inputType === "number" || inputType === "range") {
    const schema: JsonSchemaObject = { type: "number" };
    const min = parseFiniteNumber(first.getAttribute("min"));
    const max = parseFiniteNumber(first.getAttribute("max"));
    if (min !== undefined) schema.minimum = min;
    if (max !== undefined) schema.maximum = max;
    return { schema: applyMeta(schema), required: isRequired };
  }

  const schema: JsonSchemaObject = { type: "string" };
  if (inputType === "email") schema.format = "email";
  else if (inputType === "url") schema.format = "uri";
  else if (inputType === "date") schema.format = "date";

  const minLength = parseNonNegativeInt(first.getAttribute("minlength"));
  const maxLength = parseNonNegativeInt(first.getAttribute("maxlength"));
  if (minLength !== undefined) schema.minLength = minLength;
  else if (isRequired) schema.minLength = 1;
  if (maxLength !== undefined) schema.maxLength = maxLength;

  const pattern = first.getAttribute("pattern");
  if (pattern && pattern.length <= MAX_PATTERN_LENGTH) {
    schema.pattern = pattern;
  }

  return { schema: applyMeta(schema), required: isRequired };
}

function deriveFormSchema(form: HTMLFormElement): {
  schema: JsonSchemaObject;
  groups: Map<string, FormControlElement[]>;
} {
  const groups = collectNamedGroups(form);
  const properties: Record<string, JsonSchemaObject> = {};
  const required: string[] = [];

  for (const [name, controls] of groups.entries()) {
    const field = buildFieldSchema(form, controls);
    setOwnProperty(properties as Record<string, unknown>, name, field.schema);
    if (field.required) {
      required.push(name);
    }
  }

  const schema: JsonSchemaObject = {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {})
  };

  return { schema, groups };
}

function setNativeValue(el: FormControlElement, value: string): void {
  const proto =
    typeof HTMLTextAreaElement !== "undefined" && isTextAreaElement(el)
      ? HTMLTextAreaElement.prototype
      : typeof HTMLSelectElement !== "undefined" && isSelectElement(el)
        ? HTMLSelectElement.prototype
        : typeof HTMLInputElement !== "undefined"
          ? HTMLInputElement.prototype
          : undefined;
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : undefined;
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

function setNativeChecked(el: HTMLInputElement, checked: boolean): void {
  const proto = typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : undefined;
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "checked") : undefined;
  if (descriptor?.set) {
    descriptor.set.call(el, checked);
  } else {
    el.checked = checked;
  }
}

function dispatchControlEvents(el: Element): void {
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function populateControls(
  controls: FormControlElement[],
  rawValue: unknown
): void {
  const first = controls[0]!;

  // Radio group
  if (
    controls.every(
      (c) => isInputElement(c) && (c.getAttribute("type") ?? c.type).toLowerCase() === "radio"
    )
  ) {
    const target = String(rawValue);
    for (const control of controls) {
      const radio = control as HTMLInputElement;
      const shouldCheck = radio.value === target;
      if (radio.checked !== shouldCheck) {
        setNativeChecked(radio, shouldCheck);
        dispatchControlEvents(radio);
      }
    }
    return;
  }

  // Checkbox group
  if (
    controls.length > 1 &&
    controls.every(
      (c) => isInputElement(c) && (c.getAttribute("type") ?? c.type).toLowerCase() === "checkbox"
    )
  ) {
    const selected = new Set(
      (Array.isArray(rawValue) ? rawValue : [rawValue]).map((v) => String(v))
    );
    for (const control of controls) {
      const box = control as HTMLInputElement;
      const shouldCheck = selected.has(box.value);
      if (box.checked !== shouldCheck) {
        setNativeChecked(box, shouldCheck);
        dispatchControlEvents(box);
      }
    }
    return;
  }

  // Single checkbox
  if (
    controls.length === 1 &&
    isInputElement(first) &&
    (first.getAttribute("type") ?? first.type).toLowerCase() === "checkbox"
  ) {
    const shouldCheck = Boolean(rawValue);
    setNativeChecked(first, shouldCheck);
    dispatchControlEvents(first);
    return;
  }

  // <select multiple>
  if (isSelectElement(first) && first.multiple) {
    const selected = new Set(
      (Array.isArray(rawValue) ? rawValue : [rawValue]).map((v) => String(v))
    );
    for (const opt of Array.from(first.options)) {
      const val = opt.hasAttribute("value") ? opt.value : (opt.textContent?.trim() ?? "");
      opt.selected = selected.has(val);
    }
    dispatchControlEvents(first);
    return;
  }

  // Standard input, textarea, or single select
  setNativeValue(first, rawValue === null || rawValue === undefined ? "" : String(rawValue));
  dispatchControlEvents(first);
}

function findSubmitter(form: HTMLFormElement): HTMLElement | null {
  const candidate = form.querySelector(
    'button[type="submit"]:not([disabled]), button:not([type]):not([disabled]), input[type="submit"]:not([disabled])'
  );
  return typeof HTMLElement !== "undefined" && candidate instanceof HTMLElement
    ? candidate
    : null;
}

function isSubmitButton(
  el: HTMLElement | null,
  form: HTMLFormElement
): el is HTMLButtonElement | HTMLInputElement {
  if (!el) return false;
  const isButton =
    typeof HTMLButtonElement !== "undefined" &&
    el instanceof HTMLButtonElement &&
    el.type === "submit";
  const isInput =
    typeof HTMLInputElement !== "undefined" &&
    el instanceof HTMLInputElement &&
    (el.type === "submit" || el.type === "image");
  return (isButton || isInput) && (el as HTMLButtonElement).form === form;
}

function createSubmitEvent(submitter: HTMLElement | null): Event {
  if (typeof SubmitEvent === "function") {
    try {
      return new SubmitEvent("submit", {
        bubbles: true,
        cancelable: true,
        ...(submitter ? { submitter } : {})
      });
    } catch {
      // Fallback for DOM environments where SubmitEvent init rejects `submitter`
    }
  }
  return new Event("submit", { bubbles: true, cancelable: true });
}

function isAutoSubmitEnabled(form: HTMLFormElement): boolean {
  if (!form.hasAttribute("toolautosubmit")) return false;
  const val = form.getAttribute("toolautosubmit");
  return val !== "false";
}

function collectDeclarativeForms(root: ParentNode): HTMLFormElement[] {
  const found: HTMLFormElement[] = [];
  if (
    typeof Element !== "undefined" &&
    root instanceof Element &&
    root.matches("form[toolname][tooldescription]")
  ) {
    found.push(root as HTMLFormElement);
  }
  const descendants = root.querySelectorAll("form[toolname][tooldescription]");
  for (const el of descendants) {
    found.push(el as HTMLFormElement);
  }
  return found;
}

/**
 * Discovers declarative WebMCP `<form toolname="..." tooldescription="...">` elements
 * inside `root` (default: `document`), derives strict JSON Schemas from their form
 * controls (`input`, `textarea`, `select`, checkbox/radio groups, `min`/`max`/`pattern`,
 * `required`, `[toolparamdescription]`, `[toolparamtitle]`), and registers them on
 * `bridge` (default: `getDefaultBridge()`).
 *
 * Handlers populate controls using native prototype value/checked setters so React
 * controlled inputs update reliably, dispatch `input`/`change` events, and dispatch
 * `submit` (via `SubmitEvent` when available) when `toolautosubmit` is present.
 * Returns an idempotent cleanup function that unregisters all tools registered by this call.
 */
export function scanDeclarativeTools(
  options: ScanDeclarativeToolsOptions = {}
): () => void {
  const root =
    options.root ?? (typeof document !== "undefined" ? document : undefined);
  if (!root) {
    return () => undefined;
  }

  const bridge = options.bridge ?? getDefaultBridge();
  const skipExisting = options.skipExisting ?? true;
  const submitWithoutAutoSubmit = options.submitWithoutAutoSubmit ?? false;
  const existingNames = skipExisting
    ? new Set(bridge.listTools().map((t) => t.name))
    : null;

  const forms = collectDeclarativeForms(root);
  const unregisters: Array<() => void> = [];

  for (const form of forms) {
    const toolName = form.getAttribute("toolname")?.trim() ?? "";
    const description = form.getAttribute("tooldescription")?.trim() ?? "";
    if (!toolName || !description || !TOOL_NAME_RE.test(toolName)) {
      continue;
    }
    if (existingNames?.has(toolName)) {
      continue;
    }
    existingNames?.add(toolName);

    const { schema, groups } = deriveFormSchema(form);
    const autoSubmit = isAutoSubmitEnabled(form);
    const shouldSubmit = autoSubmit || submitWithoutAutoSubmit;

    const unregister = bridge.registerTool<Record<string, unknown>, unknown>({
      name: toolName,
      description,
      inputSchema: schema,
      ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
      consequentialHint: shouldSubmit,
      handler: async (args) => {
        const applied: Record<string, unknown> = {};
        if (args && typeof args === "object") {
          for (const [name, controls] of groups.entries()) {
            if (Object.hasOwn(args, name) && args[name] !== undefined) {
              const val = args[name];
              populateControls(controls, val);
              setOwnProperty(applied, name, val);
            }
          }
        }

        const submitter = findSubmitter(form);
        if (!shouldSubmit) {
          submitter?.focus?.();
          const result: DeclarativeFormToolResult = {
            toolName,
            submitted: false,
            values: applied,
            reason: "toolautosubmit_not_set"
          };
          return result;
        }

        let respondPromise: Promise<unknown> | undefined;
        const decorate = (event: Event): void => {
          try {
            Object.defineProperty(event, "agentInvoked", {
              value: true,
              configurable: true
            });
            Object.defineProperty(event, "respondWith", {
              value: (value: Promise<unknown> | unknown) => {
                respondPromise = Promise.resolve(value);
              },
              configurable: true
            });
          } catch {
            // Ignore non-extensible event objects
          }
        };

        let notCancelled: boolean;
        if (typeof form.requestSubmit === "function") {
          // requestSubmit() fires a real, trusted-path submit (constraint validation,
          // submitter, and the browser's default navigation for plain HTML forms).
          // A synthetic dispatchEvent("submit") never submits a form without JS.
          let seen: Event | undefined;
          const onSubmit = (event: Event): void => {
            seen = event;
            decorate(event);
          };
          form.addEventListener("submit", onSubmit, { capture: true });
          try {
            try {
              form.requestSubmit(isSubmitButton(submitter, form) ? submitter : undefined);
            } catch {
              form.requestSubmit();
            }
          } finally {
            form.removeEventListener("submit", onSubmit, { capture: true });
          }
          if (!seen) {
            const invalid: DeclarativeFormToolResult = {
              toolName,
              submitted: false,
              values: applied,
              reason: "validation_failed"
            };
            return invalid;
          }
          notCancelled = !seen.defaultPrevented;
        } else {
          const submitEvent = createSubmitEvent(submitter);
          decorate(submitEvent);
          notCancelled = form.dispatchEvent(submitEvent);
        }

        if (respondPromise !== undefined) {
          return await respondPromise;
        }

        const result: DeclarativeFormToolResult = {
          toolName,
          submitted: true,
          defaultPrevented: !notCancelled,
          values: applied
        };
        return result;
      }
    });

    unregisters.push(unregister);
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    for (const unregister of unregisters) {
      unregister();
    }
  };
}
