import { useEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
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

/**
 * Accessible human-in-the-loop approval modal for pending `AgentBridge` actions.
 * Press `Escape` or click Reject to deny execution, or Approve to proceed.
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

  const pending = snapshot.pendingApprovals[0];

  useEffect(() => {
    if (!pending || typeof window === "undefined") return;

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        bridge.reject(pending.id, "Rejected via Escape key");
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [bridge, pending]);

  if (!pending) {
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
    return <>{renderPrompt({ pending, formattedArgs, approve, reject })}</>;
  }

  const riskLabel = pending.destructive ? "Destructive Action" : "Confirmation Required";

  return (
    <div style={OVERLAY_STYLE} data-dom2mcp-guard="overlay">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="dom2mcp-guard-title"
        aria-describedby="dom2mcp-guard-desc"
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
          id="dom2mcp-guard-title"
          style={{ margin: "0 0 6px", fontSize: "17px", fontWeight: 600 }}
        >
          Allow agent to run <code>{pending.toolName}</code>?
        </h2>

        <p
          id="dom2mcp-guard-desc"
          style={{ margin: 0, fontSize: "13px", color: "#cbd5e1", lineHeight: 1.5 }}
        >
          {pending.description}
        </p>

        <pre style={PRE_STYLE}>
          <code>{formattedArgs}</code>
        </pre>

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
    </div>
  );
}
