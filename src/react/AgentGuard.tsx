import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode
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

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const OVERLAY_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 99998,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "16px",
  backgroundColor: "rgba(15, 23, 42, 0.65)",
  backdropFilter: "blur(2px)"
};

const DIALOG_STYLE: CSSProperties = {
  width: "100%",
  maxWidth: "480px",
  borderRadius: "12px",
  backgroundColor: "#0f172a",
  color: "#f8fafc",
  border: "1px solid #334155",
  boxShadow: "0 20px 50px rgba(0, 0, 0, 0.45)",
  padding: "20px",
  fontFamily:
    'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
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
  overflowX: "auto",
  maxHeight: "220px"
};

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute("disabled") && el.tabIndex !== -1
  );
}

/**
 * Accessible human-in-the-loop approval modal for pending `AgentBridge` actions.
 * Portals into `document.body` on the client (SSR-safe), uses React `useId()`
 * for ARIA attributes, captures and traps Tab focus, restores focus on close,
 * and supports `Escape` to reject while focus is inside the built-in dialog.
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
}: AgentGuardProps) {
  const bridge = useAgentBridge();
  const snapshot = useSyncExternalStore(
    bridge.subscribe,
    bridge.getSnapshot,
    getServerSnapshot
  );

  const [isClient, setIsClient] = useState(false);
  useEffect(() => {
    setIsClient(true);
  }, []);

  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descId = `${baseId}-desc`;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const pending = snapshot.pendingApprovals[0];
  const isOpen = Boolean(pending) && isClient;

  // Capture focus on open, focus dialog/first control, and restore focus on close
  useEffect(() => {
    if (typeof document === "undefined") return;

    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (!renderPrompt && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        const initialTarget = focusables[0] ?? dialogRef.current;
        initialTarget.focus();
      }
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    }
  }, [isOpen, renderPrompt]);

  useEffect(() => {
    return () => {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, []);

  // Keyboard handling for the built-in dialog: Escape to reject (only when focus
  // is inside the dialog) + Tab focus trap. Custom `renderPrompt` UIs own their
  // keyboard handling.
  useEffect(() => {
    if (!pending || renderPrompt || typeof window === "undefined") return;

    const handleKeyDown = (event: KeyboardEvent): void => {
      const dialog = dialogRef.current;
      if (!dialog) return;

      if (event.key === "Escape") {
        // Keyboard events target the focused element; fall back to activeElement
        // for events dispatched on window/document.
        const origin =
          event.target instanceof Element ? event.target : document.activeElement;
        const focusInside = origin !== null && dialog.contains(origin);
        if (!focusInside) return;
        event.preventDefault();
        bridge.reject(pending.id, "Rejected via Escape key");
        return;
      }

      if (event.key === "Tab" && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          dialogRef.current.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (active === last || !dialogRef.current.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [bridge, pending, renderPrompt]);

  if (!pending || !isClient || typeof document === "undefined" || !document.body) {
    return null;
  }

  let formattedArgs = "{}";
  try {
    formattedArgs = JSON.stringify(pending.args ?? {}, null, 2);
  } catch {
    formattedArgs = String(pending.args);
  }

  const approve = (): void => {
    bridge.approve(pending.id);
  };

  const reject = (reason?: string): void => {
    bridge.reject(pending.id, reason);
  };

  if (renderPrompt) {
    return createPortal(
      <>{renderPrompt({ pending, formattedArgs, approve, reject })}</>,
      document.body
    );
  }

  const riskLabel = pending.destructive ? "Destructive Action" : "Confirmation Required";

  return createPortal(
    <div style={OVERLAY_STYLE} data-dom2mcp-guard="overlay">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        style={DIALOG_STYLE}
      >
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

        <h2
          id={titleId}
          style={{ margin: "0 0 6px", fontSize: "17px", fontWeight: 600 }}
        >
          Allow agent to run <code>{pending.toolName}</code>?
        </h2>

        <p
          id={descId}
          style={{ margin: 0, fontSize: "13px", color: "#cbd5e1", lineHeight: 1.5 }}
        >
          {pending.description}
        </p>

        <pre style={PRE_STYLE}>
          <code>{formattedArgs}</code>
        </pre>
        {pending.argsAltered && (
          <p style={{ margin: 0, fontSize: "12px", color: "#fcd34d", lineHeight: 1.5 }}>
            Shortened or redacted for display. The tool receives the original arguments.
          </p>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            onClick={() => reject("Rejected by user")}
            style={{
              padding: "8px 14px",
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
    </div>,
    document.body
  );
}
