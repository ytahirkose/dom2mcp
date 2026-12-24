import type { CSSProperties, ReactNode } from "react";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import { createPortal } from "react-dom";
import type { PendingApproval } from "../types";
import { SSR_BRIDGE_SNAPSHOT, useAgentBridge } from "./context";

export interface AgentGuardPromptProps {
  pending: PendingApproval;
  formattedArgs: string;
  approve: () => void;
  reject: (reason?: string) => void;
}

export interface AgentGuardProps {
  /** Escape hatch to render a custom modal (e.g., shadcn/ui, Radix, AntD). */
  renderPrompt?: (props: AgentGuardPromptProps) => ReactNode;
  approveLabel?: string;
  rejectLabel?: string;
}

const getServerSnapshot = () => SSR_BRIDGE_SNAPSHOT;

/** After one prompt closes, the next one ignores clicks and Enter for this long. */
const QUIET_PERIOD_MS = 500;

/** The `<dialog>` covers the viewport and dims the page (its own backdrop stays transparent). */
const OVERLAY_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 99998,
  boxSizing: "border-box",
  width: "100%",
  height: "100%",
  maxWidth: "none",
  maxHeight: "none",
  margin: 0,
  border: 0,
  display: "flex",
  padding: "16px",
  overflow: "auto",
  // Modal libraries (Radix) switch pointer events off on `body` while their dialog is open.
  pointerEvents: "auto",
  backgroundColor: "rgba(15, 23, 42, 0.65)",
  backdropFilter: "blur(2px)"
};

const DIALOG_STYLE: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  maxWidth: "480px",
  // Auto margins center the panel and, unlike `align-items`, keep its top reachable by scrolling.
  margin: "auto",
  borderRadius: "12px",
  backgroundColor: "#0f172a",
  color: "#f8fafc",
  border: "1px solid #334155",
  boxShadow: "0 20px 50px rgba(0, 0, 0, 0.45)",
  padding: "20px",
  fontFamily: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
};

const PRE_STYLE: CSSProperties = {
  margin: "12px 0 16px",
  padding: "12px",
  borderRadius: "8px",
  backgroundColor: "#020617",
  border: "1px solid #1e293b",
  color: "#e2e8f0",
  fontSize: "12px",
  lineHeight: 1.5,
  // Wrapped: text past the right edge could be approved without having been seen.
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  overflow: "auto",
  maxHeight: "220px"
};

/** What libraries listen to on the document to notice interaction outside their dialog. */
const OUTSIDE_EVENTS = ["pointerdown", "mousedown", "touchstart", "focusin"];

function isUserInput(event: Event | undefined): boolean {
  return event !== undefined && /^(?:click|key|mouse|pointer|touch|submit)/.test(event.type);
}

function formatArgs(args: unknown): string {
  try {
    return JSON.stringify(args ?? {}, null, 2);
  } catch {
    return String(args);
  }
}

/**
 * Returns focus to where it was before the prompt opened. Rendered before the prompt, so its layout
 * effect runs before an `autoFocus` inside a custom prompt moves the focus.
 */
function FocusKeeper(): null {
  const previousRef = useRef<Element | null>(null);
  const mountedRef = useRef(false);

  useLayoutEffect(() => {
    previousRef.current ??= document.activeElement;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Deferred: `<StrictMode>` re-runs effects while the prompt stays open.
      queueMicrotask(() => {
        const previous = previousRef.current;
        if (mountedRef.current || !(previous instanceof HTMLElement)) return;
        if (previous.isConnected) previous.focus();
      });
    };
  }, []);

  return null;
}

interface BuiltInPromptProps {
  pending: PendingApproval;
  formattedArgs: string;
  approve: () => void;
  reject: (reason: string) => void;
  isQuiet: () => boolean;
  approveLabel: string;
  rejectLabel: string;
}

/**
 * The built-in dialog. A native modal `<dialog>`: it sits in the browser's top layer, so it stays
 * usable above an application dialog that is already open, and the page behind it is inert.
 */
function BuiltInPrompt({
  pending,
  formattedArgs,
  approve,
  reject,
  isQuiet,
  approveLabel,
  rejectLabel
}: BuiltInPromptProps) {
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descId = `${baseId}-desc`;
  const argsId = `${baseId}-args`;
  const noteId = `${baseId}-note`;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const rejectButtonRef = useRef<HTMLButtonElement | null>(null);
  const rejectByInput = (reason: string): void => {
    if (!isQuiet()) reject(reason);
  };
  const rejectRef = useRef({ byInput: rejectByInput, now: reject });

  useLayoutEffect(() => {
    rejectRef.current = { byInput: rejectByInput, now: reject };
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", ""); // jsdom, very old browsers
    }
    // Reject is the safe default for a stray Enter.
    rejectButtonRef.current?.focus();

    // The application must not react to input meant for the prompt ("Escape closes the drawer",
    // "a click outside closes the dialog"). Those listeners sit on the document, some of them in
    // the capture phase, so keys are handled on the window before them.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!dialog.contains(event.target as Node)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        rejectRef.current.byInput("Rejected via Escape key");
      } else if (event.key === "Tab") {
        const buttons = Array.from(dialog.querySelectorAll<HTMLElement>("button"));
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        const active = document.activeElement;
        const leaving = event.shiftKey ? active === first : active === last;
        if (leaving) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    };
    // Close requests other than the Escape key (Android back gesture), and `dialog.close()`.
    const onCancel = (event: Event): void => {
      event.preventDefault();
      rejectRef.current.byInput("Dismissed by user");
    };
    const onClose = (): void => rejectRef.current.now("Dialog was closed");
    const stop = (event: Event): void => event.stopPropagation();
    window.addEventListener("keydown", onKeyDown, true);
    for (const type of OUTSIDE_EVENTS) dialog.addEventListener(type, stop);
    dialog.addEventListener("cancel", onCancel);
    dialog.addEventListener("close", onClose);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      for (const type of OUTSIDE_EVENTS) dialog.removeEventListener(type, stop);
      dialog.removeEventListener("cancel", onCancel);
      dialog.removeEventListener("close", onClose);
    };
  }, []);

  const riskLabel = pending.destructive ? "Destructive Action" : "Confirmation Required";

  return (
    <dialog
      ref={dialogRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={`${descId} ${argsId}${pending.argsAltered ? ` ${noteId}` : ""}`}
      tabIndex={-1}
      style={OVERLAY_STYLE}
      data-dom2mcp-guard="overlay"
    >
      <div style={DIALOG_STYLE} data-dom2mcp-guard="dialog">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            marginBottom: "8px"
          }}
        >
          <span
            style={{
              display: "inline-block",
              padding: "3px 8px",
              borderRadius: "9999px",
              fontSize: "11px",
              fontWeight: 600,
              letterSpacing: "0.02em",
              backgroundColor: pending.destructive ? "#7f1d1d" : "#1e3a8a",
              color: pending.destructive ? "#fecaca" : "#bfdbfe"
            }}
          >
            {riskLabel}
          </span>
          <span style={{ fontSize: "12px", color: "#94a3b8" }}>dom2mcp guard</span>
        </div>

        <h2 id={titleId} style={{ margin: "0 0 6px", fontSize: "17px", fontWeight: 600 }}>
          Allow agent to run <code>{pending.toolName}</code>?
        </h2>

        <p id={descId} style={{ margin: 0, fontSize: "13px", color: "#cbd5e1", lineHeight: 1.5 }}>
          {pending.description}
        </p>

        <pre id={argsId} style={PRE_STYLE}>
          <code>{formattedArgs}</code>
        </pre>
        {pending.argsAltered && (
          <p id={noteId} style={{ margin: 0, fontSize: "12px", color: "#fcd34d", lineHeight: 1.5 }}>
            Shortened or redacted for display. The tool receives the original arguments.
            {pending.omittedArgs && ` Not shown: ${pending.omittedArgs.join(", ")}.`}
          </p>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            ref={rejectButtonRef}
            type="button"
            onClick={() => rejectByInput("Rejected by user")}
            style={{
              padding: "8px 14px",
              minHeight: "44px",
              borderRadius: "8px",
              border: "1px solid #475569",
              backgroundColor: "#1e293b",
              color: "#f8fafc",
              fontSize: "13px",
              fontWeight: 500,
              cursor: "pointer"
            }}
          >
            {rejectLabel}
          </button>
          <button
            type="button"
            onClick={approve}
            style={{
              padding: "8px 14px",
              minHeight: "44px",
              borderRadius: "8px",
              border: "1px solid transparent",
              backgroundColor: pending.destructive ? "#dc2626" : "#2563eb",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: 600,
              cursor: "pointer"
            }}
          >
            {approveLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/**
 * Accessible human-in-the-loop approval modal for pending `AgentBridge` actions.
 * Portals into `document.body` on the client (SSR-safe) as a native modal `<dialog>`: focus starts
 * on Reject, stays inside, and returns on close; `Escape` rejects.
 *
 * Every request gets its own prompt. When requests queue up, a prompt that follows another one
 * ignores clicks for half a second, so a double click never answers two requests.
 *
 * With `renderPrompt`, keyboard handling (including `Escape`) is left entirely to
 * the custom prompt so that unrelated key presses elsewhere on the page never
 * reject an approval.
 *
 * Note: `<AgentGuard />` is a UX confirmation step, not a security boundary. An
 * agent that can drive the DOM (click buttons, dispatch events, run scripts in the
 * page) can also click "Approve". Enforce real authorization on the server.
 */
export function AgentGuard({
  renderPrompt,
  approveLabel = "Approve",
  rejectLabel = "Reject"
}: AgentGuardProps): ReactNode {
  const bridge = useAgentBridge();
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, getServerSnapshot);

  const [isClient, setIsClient] = useState(false);
  useEffect(() => {
    setIsClient(true);
  }, []);

  const pending = snapshot.pendingApprovals[0];
  const pendingId = pending?.id;
  const closedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const quietUntilRef = useRef(0);

  useLayoutEffect(() => {
    if (pendingId === undefined) return;
    const shownAt = performance.now();
    quietUntilRef.current =
      shownAt - closedAtRef.current < QUIET_PERIOD_MS ? shownAt + QUIET_PERIOD_MS : 0;
    return () => {
      closedAtRef.current = performance.now();
    };
  }, [pendingId]);

  if (!pending || !isClient || typeof document === "undefined" || !document.body) {
    return null;
  }

  const formattedArgs = formatArgs(pending.args);
  const isQuiet = (): boolean => performance.now() < quietUntilRef.current;
  const approve = (): void => {
    // A custom prompt may approve from code (a rule, a timer); only a stray click is ignored.
    if (!(isQuiet() && isUserInput(window.event))) bridge.approve(pending.id);
  };
  const reject = (reason?: string): void => {
    bridge.reject(pending.id, reason);
  };

  return createPortal(
    <>
      <FocusKeeper />
      {/* Keyed: the next request must not reuse the DOM (and the focused button) of this one. */}
      <Fragment key={pending.id}>
        {renderPrompt ? (
          renderPrompt({ pending, formattedArgs, approve, reject })
        ) : (
          <BuiltInPrompt
            pending={pending}
            formattedArgs={formattedArgs}
            approve={() => {
              if (!isQuiet()) approve();
            }}
            reject={reject}
            isQuiet={isQuiet}
            approveLabel={approveLabel}
            rejectLabel={rejectLabel}
          />
        )}
      </Fragment>
    </>,
    document.body
  );
}
