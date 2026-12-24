import { detectWebMcpSupport, getDefaultBridge, type AgentBridge } from "./bridge";
import type { ConfirmPolicy, JsonSchemaObject } from "../types";
import { markHtmlPattern } from "./schema";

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
  /**
   * Keep watching `root` with a `MutationObserver` (default: `false`). Forms that are
   * added later (SPA routes, modals) are registered, removed or renamed forms are
   * unregistered, and a form whose controls change is re-registered with a fresh
   * schema. Mutations are batched: at most one re-scan per microtask. The returned
   * cleanup function disconnects the observer. No-op where `MutationObserver` is
   * unavailable (SSR).
   */
  observe?: boolean;
  /**
   * Fallback-only activity signals (default: `false`). While a discovered form is
   * being filled by an agent, sets `data-tool-form-active` on the `<form>` and
   * `data-tool-submit-active` on its submit button (stand-ins for Chrome's
   * `:tool-form-active` / `:tool-submit-active` pseudo-classes, which cannot be
   * polyfilled), and dispatches `toolactivated` / `toolcancel` events (with a
   * `toolName` property, like Chrome's) on `window`. The attributes clear on submit
   * or reset; a reset also dispatches `toolcancel`.
   *
   * Never active when native WebMCP (`document.modelContext` / `navigator.modelContext`)
   * is present, so Chrome's own events are not duplicated.
   */
  emitActivityEvents?: boolean;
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
      new RegExp("", "v");
      unicodeSetsFlagSupported = true;
    } catch {
      unicodeSetsFlagSupported = false;
    }
  }
  return unicodeSetsFlagSupported;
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
  const next = rawValue === null || rawValue === undefined ? "" : String(rawValue);
  const previous = first.value;
  setNativeValue(first, next);
  const type = isInputElement(first) ? first.type.toLowerCase() : "";
  const expected = VALUE_FORMATS[type];
  // The browser silently replaces a malformed value ("24/12/2026" in a date input) by "" / black
  if (
    expected &&
    next.trim() !== "" &&
    (type === "color" ? first.value === "#000000" && !BLACK.test(next.trim()) : first.value === "")
  ) {
    setNativeValue(first, previous);
    throw new Error(`Invalid value for "${first.name}": expected ${expected}`);
  }
  dispatchControlEvents(first);
}

/** Colors that may be black: browsers accept CSS colors, and write black for anything else. */
const BLACK = /^(?:#0+|black|[a-z]+\(.*\))$/i;

/** Input types whose value the browser discards when it is malformed. */
const VALUE_FORMATS: Record<string, string | undefined> = {
  date: "a date as YYYY-MM-DD",
  time: "a time as HH:MM",
  month: "a month as YYYY-MM",
  week: "a week as YYYY-Www",
  "datetime-local": "a date and time as YYYY-MM-DDTHH:MM",
  number: "a number",
  color: "a color as #rrggbb"
};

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
 * Capture-phase listener targets for events fired at `form`: the window (runs
 * before every page listener in the document) and the form's root node. `submit`
 * and `reset` are not composed, so for a form inside a shadow root only the
 * ShadowRoot (not the window) is on the event path.
 */
function getEventTargets(form: HTMLFormElement): EventTarget[] {
  const targets: EventTarget[] = [];
  const view = form.ownerDocument?.defaultView;
  if (view && typeof view.addEventListener === "function") targets.push(view);
  const rootNode = typeof form.getRootNode === "function" ? form.getRootNode() : null;
  if (rootNode && rootNode !== form && typeof rootNode.addEventListener === "function") {
    targets.push(rootNode);
  }
  if (targets.length === 0) targets.push(form);
  return targets;
}

function addCaptureListener(
  targets: EventTarget[],
  type: string,
  listener: (event: Event) => void
): () => void {
  for (const target of targets) target.addEventListener(type, listener, true);
  return () => {
    for (const target of targets) target.removeEventListener(type, listener, true);
  };
}

function dispatchToolEvent(form: HTMLFormElement, type: string, toolName: string): void {
  const view = form.ownerDocument?.defaultView;
  if (!view || typeof view.dispatchEvent !== "function") return;
  const EventCtor = (view as unknown as { Event?: typeof Event }).Event ?? Event;
  const event = new EventCtor(type);
  try {
    Object.defineProperty(event, "toolName", { value: toolName, enumerable: true });
  } catch {
    // Ignore non-extensible event objects
  }
  view.dispatchEvent(event);
}

interface RegisteredForm {
  toolName: string;
  description: string;
  autoSubmit: boolean;
  schemaKey: string;
  unregister: () => void;
  /** Clears fallback activity state (attributes + listeners), if any. */
  clearActivity: () => void;
  /** Calls in progress and whether an observed change is waiting for them. */
  inFlight: { count: number; releaseWhenIdle: boolean };
}

/**
 * Discovers declarative WebMCP `<form toolname="..." tooldescription="...">` elements
 * inside `root` (default: `document`), derives strict JSON Schemas from their form
 * controls (`input`, `textarea`, `select`, checkbox/radio groups, `min`/`max`, anchored
 * `pattern`, `required`, `[toolparamdescription]`, legacy `[toolparamtitle]`), and
 * registers them on `bridge` (default: `getDefaultBridge()`).
 *
 * Handlers populate controls using native prototype value/checked setters so React
 * controlled inputs update reliably, dispatch `input`/`change` events, and submit with
 * `form.requestSubmit()` when `toolautosubmit` is present (`agentInvoked` /
 * `respondWith` are set on the real submit event before any page listener sees it).
 * With `observe: true` forms added/removed/changed later are tracked.
 * Returns an idempotent cleanup function that unregisters all tools registered by this
 * call (and disconnects the observer).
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
  const emitActivityEvents = options.emitActivityEvents ?? false;
  const owned = new Map<HTMLFormElement, RegisteredForm>();
  let scheduleRescan: (() => void) | undefined;

  const registerForm = (form: HTMLFormElement, takenNames: Set<string> | null): void => {
    const toolName = form.getAttribute("toolname")?.trim() ?? "";
    const description = form.getAttribute("tooldescription")?.trim() ?? "";
    if (!toolName || !description || !TOOL_NAME_RE.test(toolName)) {
      return;
    }
    if (takenNames?.has(toolName)) {
      return;
    }
    takenNames?.add(toolName);

    const { schema, groups } = deriveFormSchema(form);
    const autoSubmit = isAutoSubmitEnabled(form);
    const shouldSubmit = autoSubmit || submitWithoutAutoSubmit;

    // Calls in progress for this form. While one runs, an observed change defers
    // unregistering the tool (see `releaseWhenIdle`) so the call can finish.
    const inFlight = { count: 0, releaseWhenIdle: false };
    const trackInFlight = async <T>(run: () => Promise<T>): Promise<T> => {
      inFlight.count += 1;
      try {
        return await run();
      } finally {
        inFlight.count -= 1;
        if (inFlight.count === 0 && inFlight.releaseWhenIdle) {
          inFlight.releaseWhenIdle = false;
          const entry = owned.get(form);
          if (entry?.inFlight === inFlight) {
            release(form, entry);
            scheduleRescan?.();
          }
        }
      }
    };

    let clearActivity: () => void = () => undefined;
    const activate = (submitter: HTMLElement | null): void => {
      clearActivity();
      if (!emitActivityEvents || detectWebMcpSupport().hasModelContext) return;
      form.setAttribute("data-tool-form-active", "");
      submitter?.setAttribute("data-tool-submit-active", "");
      const targets = getEventTargets(form);
      let active = true;
      const onSubmit = (event: Event): void => {
        if (event.target === form) clearActivity();
      };
      const onReset = (event: Event): void => {
        if (event.target !== form || !active) return;
        clearActivity();
        dispatchToolEvent(form, "toolcancel", toolName);
      };
      // Capture on the window and the root node so the state clears even if a page
      // handler stops propagation and for forms inside a shadow root. `active`
      // keeps toolcancel to one event when both listeners see the reset.
      const removeSubmit = addCaptureListener(targets, "submit", onSubmit);
      const removeReset = addCaptureListener(targets, "reset", onReset);
      clearActivity = () => {
        active = false;
        removeSubmit();
        removeReset();
        form.removeAttribute("data-tool-form-active");
        submitter?.removeAttribute("data-tool-submit-active");
        clearActivity = () => undefined;
      };
      dispatchToolEvent(form, "toolactivated", toolName);
    };

    const unregister = bridge.registerTool<Record<string, unknown>, unknown>({
      name: toolName,
      description,
      inputSchema: schema,
      ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
      consequentialHint: shouldSubmit,
      handler: (args) => trackInFlight(async () => {
        const submitter = findSubmitter(form);
        activate(submitter);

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
          // The decorating listener sits on the window in the capture phase so it runs
          // before every page listener (document/ancestor capture handlers, React's
          // root listener) and still sees the event if one of them stops propagation.
          let seen: Event | undefined;
          const onSubmit = (event: Event): void => {
            if (event.target !== form || seen) return;
            seen = event;
            decorate(event);
          };
          const removeSubmit = addCaptureListener(getEventTargets(form), "submit", onSubmit);
          try {
            try {
              form.requestSubmit(isSubmitButton(submitter, form) ? submitter : undefined);
            } catch {
              form.requestSubmit();
            }
          } finally {
            removeSubmit();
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
        clearActivity();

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
      })
    });

    owned.set(form, {
      toolName,
      description,
      autoSubmit,
      schemaKey: JSON.stringify(schema),
      unregister,
      clearActivity: () => clearActivity(),
      inFlight
    });
  };

  const release = (form: HTMLFormElement, entry: RegisteredForm): void => {
    owned.delete(form);
    entry.clearActivity();
    entry.unregister();
  };

  const takenNamesSnapshot = (): Set<string> | null => {
    // Includes this scan's own registrations, so a second form with the same
    // toolname never replaces the first one.
    return skipExisting ? new Set(bridge.listTools().map((t) => t.name)) : null;
  };

  const initialTaken = takenNamesSnapshot();
  for (const form of collectDeclarativeForms(root)) {
    registerForm(form, initialTaken);
  }

  let cleaned = false;
  let observer: MutationObserver | null = null;

  if (options.observe && typeof MutationObserver !== "undefined") {
    let scheduled = false;
    const touched = new Set<Node>();

    const rescan = (): void => {
      scheduled = false;
      if (cleaned) return;
      const changedTargets = Array.from(touched);
      touched.clear();

      // Unregisters `form` now, or after its in-flight calls finish (the tool
      // stays registered until then, and a rescan runs afterwards).
      const releaseChanged = (form: HTMLFormElement, entry: RegisteredForm): void => {
        if (entry.inFlight.count > 0) {
          entry.inFlight.releaseWhenIdle = true;
        } else {
          release(form, entry);
        }
      };

      for (const [form, entry] of Array.from(owned.entries())) {
        if (entry.inFlight.releaseWhenIdle) continue;
        const stillPresent =
          form.isConnected && (root === form || (root as Node).contains?.(form) !== false);
        const name = form.getAttribute("toolname")?.trim() ?? "";
        const description = form.getAttribute("tooldescription")?.trim() ?? "";
        if (
          !stillPresent ||
          name !== entry.toolName ||
          description !== entry.description ||
          isAutoSubmitEnabled(form) !== entry.autoSubmit
        ) {
          releaseChanged(form, entry);
          continue;
        }
        if (changedTargets.some((node) => node === form || form.contains(node))) {
          if (JSON.stringify(deriveFormSchema(form).schema) !== entry.schemaKey) {
            releaseChanged(form, entry);
          }
        }
      }

      const taken = takenNamesSnapshot();
      for (const form of collectDeclarativeForms(root)) {
        if (!owned.has(form)) {
          registerForm(form, taken);
        }
      }
    };

    scheduleRescan = () => {
      if (scheduled || cleaned) return;
      scheduled = true;
      queueMicrotask(rescan);
    };
    observer = new MutationObserver((records) => {
      for (const record of records) touched.add(record.target);
      scheduleRescan?.();
    });
    observer.observe(root as Node, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "toolname",
        "tooldescription",
        "toolautosubmit",
        "name",
        "type",
        "required",
        "disabled",
        "pattern",
        "min",
        "max",
        "minlength",
        "maxlength",
        "multiple",
        "value",
        "toolparamdescription",
        "toolparamtitle"
      ]
    });
  }

  return () => {
    if (cleaned) return;
    cleaned = true;
    observer?.disconnect();
    observer = null;
    for (const [form, entry] of Array.from(owned.entries())) {
      release(form, entry);
    }
  };
}
