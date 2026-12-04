import { useState, useSyncExternalStore, type CSSProperties } from "react";
import { SSR_BRIDGE_SNAPSHOT, useAgentBridge } from "./context";

export type AgentXRayPosition =
  | "bottom-right"
  | "bottom-left"
  | "top-right"
  | "top-left";

export interface AgentXRayProps {
  defaultOpen?: boolean;
  position?: AgentXRayPosition;
}

const getServerSnapshot = () => SSR_BRIDGE_SNAPSHOT;

function getCornerStyle(position: AgentXRayPosition): CSSProperties {
  const base: CSSProperties = {
    position: "fixed",
    zIndex: 99990,
    fontFamily:
      'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  };
  switch (position) {
    case "top-left":
      return { ...base, top: "16px", left: "16px" };
    case "top-right":
      return { ...base, top: "16px", right: "16px" };
    case "bottom-left":
      return { ...base, bottom: "16px", left: "16px" };
    case "bottom-right":
    default:
      return { ...base, bottom: "16px", right: "16px" };
  }
}

/**
 * Toggleable developer HUD inspecting native WebMCP vs fallback status,
 * registered tools, quick test invocations, and the live audit log.
 */
export function AgentXRay({
  defaultOpen = false,
  position = "bottom-right"
}: AgentXRayProps) {
  const bridge = useAgentBridge();
  const snapshot = useSyncExternalStore(
    bridge.subscribe,
    bridge.getSnapshot,
    getServerSnapshot
  );

  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [argsByTool, setArgsByTool] = useState<Record<string, string>>({});
  const [lastInvokeMessage, setLastInvokeMessage] = useState<string | null>(null);

  const handleQuickInvoke = async (toolName: string): Promise<void> => {
    const raw = argsByTool[toolName] ?? "{}";
    let parsed: unknown = {};
    try {
      parsed = raw.trim().length > 0 ? JSON.parse(raw) : {};
    } catch (err) {
      setLastInvokeMessage(
        `Invalid JSON for ${toolName}: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    const res = await bridge.callTool(toolName, parsed, { source: "bridge" });
    setLastInvokeMessage(
      res.ok
        ? `${toolName} succeeded (${res.durationMs}ms)`
        : `${toolName} failed: ${res.error ?? "unknown error"}`
    );
  };

  const containerStyle = getCornerStyle(position);
  const recentAudit = snapshot.auditLog.slice(-10).reverse();

  return (
    <div style={containerStyle} data-dom2mcp-xray="container">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-label="Toggle AgentXRay Inspector"
        onClick={() => setIsOpen((prev) => !prev)}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "8px",
          padding: "8px 12px",
          borderRadius: "9999px",
          border: "1px solid #334155",
          backgroundColor: "#0f172a",
          color: "#f8fafc",
          fontSize: "12px",
          fontWeight: 600,
          cursor: "pointer",
          boxShadow: "0 8px 24px rgba(0, 0, 0, 0.3)"
        }}
      >
        <span>AgentXRay</span>
        <span
          style={{
            padding: "2px 6px",
            borderRadius: "9999px",
            fontSize: "10px",
            backgroundColor: snapshot.webMcp.supported ? "#14532d" : "#1e293b",
            color: snapshot.webMcp.supported ? "#bbf7d0" : "#cbd5e1"
          }}
        >
          {snapshot.webMcp.supported ? "WebMCP Native" : "Fallback Bridge"}
        </span>
        <span style={{ color: "#94a3b8" }}>({snapshot.tools.length})</span>
      </button>

      {isOpen && (
        <section
          role="region"
          aria-label="dom2mcp AgentXRay Inspector"
          style={{
            marginTop: "8px",
            width: "360px",
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "480px",
            overflowY: "auto",
            borderRadius: "12px",
            border: "1px solid #334155",
            backgroundColor: "#0f172a",
            color: "#f8fafc",
            padding: "14px",
            fontSize: "12px",
            boxShadow: "0 20px 50px rgba(0, 0, 0, 0.45)"
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "10px",
              paddingBottom: "8px",
              borderBottom: "1px solid #1e293b"
            }}
          >
            <strong>dom2mcp Inspector</strong>
            <span style={{ color: snapshot.webMcp.supported ? "#4ade80" : "#38bdf8" }}>
              {snapshot.webMcp.supported
                ? "navigator.modelContext active"
                : "window.__DOM2MCP__ active"}
            </span>
          </div>

          {lastInvokeMessage && (
            <div
              role="status"
              style={{
                marginBottom: "10px",
                padding: "6px 8px",
                borderRadius: "6px",
                backgroundColor: "#1e293b",
                color: "#e2e8f0",
                fontSize: "11px"
              }}
            >
              {lastInvokeMessage}
            </div>
          )}

          <div style={{ marginBottom: "12px" }}>
            <div style={{ fontWeight: 600, marginBottom: "6px", color: "#cbd5e1" }}>
              Registered Tools ({snapshot.tools.length})
            </div>
            {snapshot.tools.length === 0 ? (
              <div style={{ color: "#64748b" }}>No tools registered yet.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {snapshot.tools.map((tool) => (
                  <div
                    key={tool.name}
                    style={{
                      padding: "8px",
                      borderRadius: "8px",
                      backgroundColor: "#020617",
                      border: "1px solid #1e293b"
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "6px"
                      }}
                    >
                      <code style={{ color: "#38bdf8", fontWeight: 600 }}>{tool.name}</code>
                      <span style={{ fontSize: "10px", color: "#94a3b8" }}>
                        confirm: {tool.confirm}
                        {tool.destructive ? " · destructive" : ""}
                      </span>
                    </div>
                    <div style={{ color: "#cbd5e1", margin: "4px 0 6px", fontSize: "11px" }}>
                      {tool.description}
                    </div>
                    <div style={{ display: "flex", gap: "6px" }}>
                      <input
                        type="text"
                        aria-label={`JSON arguments for ${tool.name}`}
                        value={argsByTool[tool.name] ?? "{}"}
                        onChange={(e) =>
                          setArgsByTool((prev) => ({
                            ...prev,
                            [tool.name]: e.target.value
                          }))
                        }
                        style={{
                          flex: 1,
                          minWidth: 0,
                          padding: "4px 6px",
                          borderRadius: "6px",
                          border: "1px solid #334155",
                          backgroundColor: "#0f172a",
                          color: "#f8fafc",
                          fontSize: "11px"
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          void handleQuickInvoke(tool.name);
                        }}
                        style={{
                          padding: "4px 8px",
                          borderRadius: "6px",
                          border: "1px solid #334155",
                          backgroundColor: "#1d4ed8",
                          color: "#ffffff",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer"
                        }}
                      >
                        Invoke
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "6px"
              }}
            >
              <span style={{ fontWeight: 600, color: "#cbd5e1" }}>
                Audit Log ({snapshot.auditLog.length})
              </span>
              {snapshot.auditLog.length > 0 && (
                <button
                  type="button"
                  onClick={() => bridge.clearAuditLog()}
                  style={{
                    padding: "2px 6px",
                    borderRadius: "4px",
                    border: "1px solid #334155",
                    backgroundColor: "transparent",
                    color: "#94a3b8",
                    fontSize: "10px",
                    cursor: "pointer"
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            {recentAudit.length === 0 ? (
              <div style={{ color: "#64748b" }}>No invocations recorded.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {recentAudit.map((entry) => (
                  <div
                    key={entry.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "8px",
                      padding: "4px 6px",
                      borderRadius: "6px",
                      backgroundColor: "#020617",
                      fontSize: "11px"
                    }}
                  >
                    <span>
                      <code>{entry.toolName}</code>{" "}
                      <span
                        style={{
                          color: entry.status === "success" ? "#4ade80" : "#f87171"
                        }}
                      >
                        [{entry.status}]
                      </span>
                    </span>
                    <span style={{ color: "#94a3b8" }}>{entry.durationMs}ms</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
