/** The form's submit buttons, including ones outside it that point to it with `form="id"`. */
function submitButtons(form: HTMLFormElement): Array<HTMLButtonElement | HTMLInputElement> {
  return Array.from(form.elements).filter(
    (el): el is HTMLButtonElement | HTMLInputElement =>
      // By tag name: the form may live in another document (iframe), where `instanceof` fails.
      (el.localName === "button" || el.localName === "input") &&
      (el as HTMLButtonElement).type === "submit"
  );
}

export function findSubmitter(form: HTMLFormElement): HTMLElement | null {
  return submitButtons(form).find((button) => !button.matches(":disabled")) ?? null;
}

/** A person cannot submit a form whose submit buttons are all disabled. */
export function isSubmitDisabled(form: HTMLFormElement): boolean {
  const buttons = submitButtons(form);
  return buttons.length > 0 && buttons.every((button) => button.matches(":disabled"));
}

/** Form libraries validate asynchronously before they enable a "disabled until valid" button. */
const SUBMIT_ENABLE_TIMEOUT_MS = 1000;
const SUBMIT_POLL_MS = 20;

export async function waitForSubmitEnabled(
  form: HTMLFormElement,
  signal: AbortSignal | undefined
): Promise<void> {
  const deadline = Date.now() + SUBMIT_ENABLE_TIMEOUT_MS;
  while (isSubmitDisabled(form) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SUBMIT_POLL_MS));
    // A cancelled or timed out call must not submit the form afterwards.
    signal?.throwIfAborted();
  }
}

export function isSubmitButton(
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

export function createSubmitEvent(submitter: HTMLElement | null): Event {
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

export function isAutoSubmitEnabled(form: HTMLFormElement): boolean {
  if (!form.hasAttribute("toolautosubmit")) return false;
  const val = form.getAttribute("toolautosubmit");
  return val !== "false";
}
