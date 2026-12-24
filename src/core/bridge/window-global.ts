import type {
  AgentAuditEntry,
  AgentCallOptions,
  AgentCallResult,
  AgentContextEntry,
  McpResourceContent,
  McpResourceDescriptor,
  PendingApproval,
  RegisteredToolInfo,
  WebMcpSupportInfo
} from "../../types";
import type { AgentBridge } from "./agent-bridge";

export interface Dom2McpWindowGlobal {
  version: string;
  listTools: () => RegisteredToolInfo[];
  callTool: <T = unknown>(
    name: string,
    args?: unknown,
    options?: AgentCallOptions
  ) => Promise<AgentCallResult<T>>;
  getContext: () => Record<string, AgentContextEntry>;
  listResources: () => McpResourceDescriptor[];
  readResource: (uri: string) => McpResourceContent | null;
  whenReady: () => Promise<void>;
  detectWebMcpSupport: () => WebMcpSupportInfo;
  getPendingApprovals?: () => PendingApproval[];
  approve?: (id: string) => boolean;
  reject?: (id: string, reason?: string) => boolean;
  getAuditLog?: () => AgentAuditEntry[];
  bridge?: AgentBridge;
}

declare global {
  interface Window {
    __DOM2MCP__?: Dom2McpWindowGlobal;
  }
}

/** What the binding needs to know about its bridge. */
export interface GlobalBindingOwner {
  readonly binding: Dom2McpWindowGlobal;
}

/** Mounted owners in mount order; the next one takes over when the active one unmounts. */
const mountedOwners = new Set<GlobalBindingOwner>();
const ownersByBinding = new WeakMap<Dom2McpWindowGlobal, GlobalBindingOwner>();

function warn(message: string): void {
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(`[dom2mcp] ${message}`);
  }
}

/** Publishes `window.__DOM2MCP__` unless another bridge or foreign code already owns it. */
export function attachGlobal(owner: GlobalBindingOwner): void {
  if (typeof window === "undefined") return;
  ownersByBinding.set(owner.binding, owner);

  const existing = window.__DOM2MCP__;
  if (existing === undefined) {
    // Entries left from bridges whose global binding was deleted by other code.
    mountedOwners.clear();
    mountedOwners.add(owner);
    window.__DOM2MCP__ = owner.binding;
    return;
  }

  mountedOwners.add(owner);
  if (existing === owner.binding) return;
  if (ownersByBinding.has(existing)) {
    warn(
      "window.__DOM2MCP__ is already owned by an active AgentBridge. Skipping overwrite to prevent clobbering active tools; pass exposeGlobal: false for secondary providers."
    );
  } else {
    warn("window.__DOM2MCP__ is already defined externally. Skipping overwrite.");
  }
}

/** Removes the binding if `owner` holds it and hands `window.__DOM2MCP__` to the next bridge. */
export function detachGlobal(owner: GlobalBindingOwner): void {
  mountedOwners.delete(owner);
  if (typeof window === "undefined" || window.__DOM2MCP__ !== owner.binding) return;
  delete window.__DOM2MCP__;
  const [next] = mountedOwners;
  if (next) window.__DOM2MCP__ = next.binding;
}
