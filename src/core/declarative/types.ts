import type { ConfirmPolicy } from "../../types";
import type { AgentBridge } from "../bridge";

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
   * polyfilled), and dispatches `toolactivated` / `toolcancel` events with a
   * `toolName` property on `window`. (Chrome dispatches its own on
   * `document.modelContext`.) The attributes clear on submit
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
   * validation blocked `requestSubmit()`; no `submit` event fired), or
   * `submit_disabled` (every submit button is disabled after filling the form).
   */
  reason?: "toolautosubmit_not_set" | "validation_failed" | "submit_disabled";
}
