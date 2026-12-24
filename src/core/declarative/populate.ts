import type { FormControlElement } from "./controls";
import { inputType, isSelectElement, isTextAreaElement } from "./controls";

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

/**
 * A real click, because React listens for `click` (not `change`) on checkboxes and radios: setting
 * `checked` would leave a controlled component on its old state.
 */
function toggle(el: HTMLInputElement, checked: boolean): void {
  if (el.checked === checked) return;
  el.click();
  if (el.checked !== checked) {
    throw new Error(`"${el.name}" did not accept the value`);
  }
}

function dispatchControlEvents(el: Element): void {
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

const toStringSet = (value: unknown): Set<string> =>
  new Set((Array.isArray(value) ? value : [value]).map(String));

/** Fills one named field and returns the value it has now. */
export function populateControls(controls: FormControlElement[], rawValue: unknown): unknown {
  const first = controls[0]!;

  if (controls.every((c) => inputType(c) === "radio")) {
    const target = (controls as HTMLInputElement[]).find(
      (radio) => radio.value === String(rawValue)
    );
    if (target) toggle(target, true); // the browser unchecks the others
    return rawValue;
  }

  if (controls.every((c) => inputType(c) === "checkbox")) {
    const boxes = controls as HTMLInputElement[];
    if (boxes.length === 1) {
      toggle(boxes[0]!, Boolean(rawValue));
      return rawValue;
    }
    const selected = toStringSet(rawValue);
    for (const box of boxes) toggle(box, selected.has(box.value));
    return rawValue;
  }

  // <select multiple>
  if (isSelectElement(first) && first.multiple) {
    const selected = toStringSet(rawValue);
    for (const opt of Array.from(first.options)) {
      const val = opt.hasAttribute("value") ? opt.value : (opt.textContent?.trim() ?? "");
      opt.selected = selected.has(val);
    }
    dispatchControlEvents(first);
    return rawValue;
  }

  // Standard input, textarea, or single select
  const next = rawValue === null || rawValue === undefined ? "" : String(rawValue);
  const previous = first.value;
  setNativeValue(first, next);
  const type = inputType(first);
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
  if (type === "password") return "[REDACTED]";
  // A range clamps to its limits; report what will really be submitted.
  return type === "range" ? Number(first.value) : rawValue;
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

/** The current value of a field, in the shape its derived schema expects. */
export function readControls(controls: FormControlElement[]): unknown {
  const first = controls[0]!;
  const inputs = controls as HTMLInputElement[];
  const type = inputType(first);
  if (type === "radio") return inputs.find((radio) => radio.checked)?.value;
  if (type === "checkbox") {
    if (inputs.length === 1) return inputs[0]!.checked;
    return inputs.filter((box) => box.checked).map((box) => box.value);
  }
  if (isSelectElement(first) && first.multiple) {
    return Array.from(first.selectedOptions, (option) => option.value);
  }
  if (first.value === "") return undefined;
  return type === "number" || type === "range" ? Number(first.value) : first.value;
}
