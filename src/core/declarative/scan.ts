import { detectWebMcpSupport, getDefaultBridge } from "../bridge";
import { setOwnProperty } from "../shared/objects";
import { collectNamedGroups, inputType } from "./controls";
import { deriveFormSchema } from "./form-schema";
import { populateControls, readControls } from "./populate";
import {
  createSubmitEvent,
  findSubmitter,
  isAutoSubmitEnabled,
  isSubmitButton,
  isSubmitDisabled,
  waitForSubmitEnabled
} from "./submit";
import type { DeclarativeFormToolResult, ScanDeclarativeToolsOptions } from "./types";

const TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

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

/** `<input name="requestSubmit">` hides the method on the form, hence the prototype. */
function getRequestSubmit(
  form: HTMLFormElement
): ((submitter?: HTMLElement | null) => void) | undefined {
  const own: unknown = form.requestSubmit;
  const method = typeof own === "function" ? own : HTMLFormElement.prototype.requestSubmit;
  return typeof method === "function" ? method.bind(form) : undefined;
}

interface RegisteredForm {
  toolName: string;
  description: string;
  autoSubmit: boolean;
  schemaKey: string;
  /** Controls outside the form (`<input form="id">`) when it was registered. */
  outsideControls: Element[];
  unregister: () => void;
  /** Clears fallback activity state (attributes + listeners), if any. */
  clearActivity: () => void;
  /** Calls in progress and whether an observed change is waiting for them. */
  inFlight: { count: number; releaseWhenIdle: boolean };
}

/** The form's controls that are not inside it but point to it with a `form` attribute. */
function controlsOutside(form: HTMLFormElement): Element[] {
  return Array.from(form.elements).filter((control) => !form.contains(control));
}

/**
 * Discovers declarative WebMCP `<form toolname="..." tooldescription="...">` elements
 * inside `root` (default: `document`), derives strict JSON Schemas from their form
 * controls (`input`, `textarea`, `select`, checkbox/radio groups, `min`/`max`, anchored
 * `pattern`, `required`, `[toolparamdescription]`, legacy `[toolparamtitle]`), and
 * registers them on `bridge` (default: `getDefaultBridge()`).
 *
 * Handlers populate controls with native value setters plus `input`/`change` events, and click
 * checkboxes and radios, so React controlled inputs update; they submit with
 * `form.requestSubmit()` when `toolautosubmit` is present (`agentInvoked` /
 * `respondWith` are set on the real submit event before any page listener sees it).
 * With `observe: true` forms added/removed/changed later are tracked.
 * Returns an idempotent cleanup function that unregisters all tools registered by this
 * call (and disconnects the observer).
 */
export function scanDeclarativeTools(options: ScanDeclarativeToolsOptions = {}): () => void {
  const root = options.root ?? (typeof document !== "undefined" ? document : undefined);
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
    // `<input name="getAttribute">` replaces the form's own method; skip such a form, not the scan.
    if (typeof form.getAttribute !== "function" || !("namedItem" in form.elements)) {
      return;
    }
    const toolName = form.getAttribute("toolname")?.trim() ?? "";
    const description = form.getAttribute("tooldescription")?.trim() ?? "";
    if (!toolName || !description || !TOOL_NAME_RE.test(toolName)) {
      return;
    }
    if (takenNames?.has(toolName)) {
      return;
    }
    takenNames?.add(toolName);

    const schema = deriveFormSchema(form);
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

    // Whatever their names are, they must not show up in the approval prompt or the audit log.
    const passwordFields = Array.from(collectNamedGroups(form))
      .filter(([, controls]) => controls.some((control) => inputType(control) === "password"))
      .map(([name]) => name);

    let submitting = false;
    // Chrome also registers the form by itself and submits it without asking this bridge. When the
    // tool needs approval, hold such a submit and run it as a normal, guarded call.
    const onNativeSubmit = (event: Event): void => {
      const nativeEvent = event as Event & {
        agentInvoked?: boolean;
        respondWith?: (result: Promise<unknown>) => void;
      };
      if (event.target !== form || submitting || !nativeEvent.agentInvoked) return;
      const info = bridge.listTools().find((tool) => tool.name === toolName);
      if (!autoSubmit || info?.confirm !== "always") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const args: Record<string, unknown> = {};
      for (const [name, controls] of collectNamedGroups(form)) {
        const value = readControls(controls);
        if (value !== undefined) setOwnProperty(args, name, value);
      }
      const result = bridge.callTool(toolName, args, { source: "webmcp" }).then((res) => {
        if (!res.ok) throw new Error(res.error ?? "Tool execution failed");
        return res.data;
      });
      if (typeof nativeEvent.respondWith === "function") nativeEvent.respondWith(result);
      else result.catch(() => undefined);
    };
    const removeNativeSubmit = addCaptureListener(getEventTargets(form), "submit", onNativeSubmit);

    const unregisterTool = bridge.registerTool<Record<string, unknown>, unknown>(
      {
        name: toolName,
        description,
        inputSchema: schema,
        ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
        consequentialHint: shouldSubmit,
        handler: (args, { signal }) =>
          trackInFlight(async () => {
            activate(findSubmitter(form));

            const applied: Record<string, unknown> = {};
            if (args && typeof args === "object") {
              for (const [name, value] of Object.entries(args)) {
                if (value === undefined) continue;
                // Looked up now, not when the form was scanned: a framework may have replaced the
                // inputs or made one read-only since.
                const controls = collectNamedGroups(form).get(name);
                if (!controls) throw new Error(`"${name}" cannot be edited right now`);
                setOwnProperty(applied, name, populateControls(controls, value));
              }
            }
            // Lets frameworks that update the DOM in a microtask catch up before submitting.
            await null;
            if (shouldSubmit) await waitForSubmitEnabled(form, signal);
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

            if (isSubmitDisabled(form)) {
              const blocked: DeclarativeFormToolResult = {
                toolName,
                submitted: false,
                values: applied,
                reason: "submit_disabled"
              };
              return blocked;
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
            const requestSubmit = getRequestSubmit(form);
            if (requestSubmit) {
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
              submitting = true;
              try {
                try {
                  requestSubmit(isSubmitButton(submitter, form) ? submitter : undefined);
                } catch {
                  requestSubmit();
                }
              } finally {
                submitting = false;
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
      },
      { owner: form, hiddenArgs: passwordFields }
    );

    owned.set(form, {
      toolName,
      description,
      autoSubmit,
      schemaKey: JSON.stringify(schema),
      outsideControls: controlsOutside(form),
      unregister: () => {
        removeNativeSubmit();
        unregisterTool();
      },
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
        const isAssociatedControl = (node: Node): boolean => {
          if (node === form || form.contains(node)) return true;
          const el = node as Element;
          return (
            (node as HTMLInputElement).form === form ||
            Boolean(
              form.id &&
                typeof el.getAttribute === "function" &&
                el.getAttribute("form") === form.id
            )
          );
        };
        // A control that left the form, or was added or removed elsewhere on the page, is not
        // among the changed nodes that belong to the form: compare the list itself.
        const outside = controlsOutside(form);
        const outsideChanged =
          outside.length !== entry.outsideControls.length ||
          outside.some((control, i) => control !== entry.outsideControls[i]);
        if (outsideChanged) entry.outsideControls = outside;
        if (outsideChanged || changedTargets.some(isAssociatedControl)) {
          if (JSON.stringify(deriveFormSchema(form)) !== entry.schemaKey) {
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
        "readonly",
        "pattern",
        "min",
        "max",
        "minlength",
        "maxlength",
        "multiple",
        "value",
        "toolparamdescription",
        "toolparamtitle",
        "form",
        "id"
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
