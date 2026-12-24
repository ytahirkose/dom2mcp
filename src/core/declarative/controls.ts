export type FormControlElement = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

export function isFormControl(el: Element): el is FormControlElement {
  const tag = el.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

export function isInputElement(el: FormControlElement): el is HTMLInputElement {
  return el.tagName.toLowerCase() === "input";
}

export function isSelectElement(el: FormControlElement): el is HTMLSelectElement {
  return el.tagName.toLowerCase() === "select";
}

export function isTextAreaElement(el: FormControlElement): el is HTMLTextAreaElement {
  return el.tagName.toLowerCase() === "textarea";
}

/** Lowercase `type` of an `<input>`, as written in the markup; "" for other controls. */
export function inputType(el: FormControlElement): string {
  return isInputElement(el) ? (el.getAttribute("type") ?? el.type ?? "text").toLowerCase() : "";
}

const SKIPPED_INPUT_TYPES = new Set(["hidden", "submit", "button", "reset", "image", "file"]);
/** `readonly` has no effect on these. */
const IGNORES_READONLY = new Set(["checkbox", "radio", "range", "color"]);

/** Whether a person could edit the control; an agent gets no more access than that. */
function isEditable(el: FormControlElement): boolean {
  if (el.matches(":disabled")) return false; // also inside `<fieldset disabled>`
  const type = inputType(el);
  if (SKIPPED_INPUT_TYPES.has(type)) return false;
  return isSelectElement(el) || !el.readOnly || IGNORES_READONLY.has(type);
}

/** The editable controls of `form` as they are now, grouped by `name`. */
export function collectNamedGroups(form: HTMLFormElement): Map<string, FormControlElement[]> {
  const groups = new Map<string, FormControlElement[]>();
  for (const el of form.elements) {
    if (!isFormControl(el) || !isEditable(el)) continue;
    const name = el.getAttribute("name")?.trim() ?? "";
    if (!name) continue;
    const list = groups.get(name);
    if (list) list.push(el);
    else groups.set(name, [el]);
  }
  return groups;
}
