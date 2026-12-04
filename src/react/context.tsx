import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";
import { createAgentBridge, getDefaultBridge, type AgentBridge } from "../core/bridge";
import type { AgentBridgeOptions, AgentBridgeSnapshot, WebMcpSupportInfo } from "../types";

const AgentBridgeContext = createContext<AgentBridge | null>(null);

const SSR_WEBMCP_INFO: WebMcpSupportInfo = {
  supported: false,
  environment: "ssr",
  hasNavigator: false,
  hasModelContext: false,
  hasRegisterTool: false,
  hasUnregisterTool: false,
  hasProvideContext: false
};

export const SSR_BRIDGE_SNAPSHOT: AgentBridgeSnapshot = {
  tools: [],
  pendingApprovals: [],
  auditLog: [],
  context: {},
  webMcp: SSR_WEBMCP_INFO
};

export interface AgentProviderProps {
  /** Optional external `AgentBridge` instance. If omitted, a scoped bridge is created. */
  bridge?: AgentBridge;
  /** Options forwarded to `createAgentBridge` when `bridge` prop is not provided. */
  options?: AgentBridgeOptions;
  children: ReactNode;
}

/**
 * Provides an `AgentBridge` instance to all descendant React hooks and components.
 */
export function AgentProvider({
  bridge,
  options,
  children
}: AgentProviderProps) {
  const [ownedBridge] = useState<AgentBridge | null>(() =>
    bridge ? null : createAgentBridge(options)
  );

  const activeBridge = useMemo(
    () => bridge ?? ownedBridge ?? getDefaultBridge(),
    [bridge, ownedBridge]
  );

  useEffect(() => {
    if (!ownedBridge) return;
    return () => {
      ownedBridge.destroy();
    };
  }, [ownedBridge]);

  return (
    <AgentBridgeContext.Provider value={activeBridge}>
      {children}
    </AgentBridgeContext.Provider>
  );
}

/**
 * Returns the nearest `AgentBridge` from `<AgentProvider>`, falling back to
 * `getDefaultBridge()` when used outside a provider.
 */
export function useAgentBridge(): AgentBridge {
  const ctx = useContext(AgentBridgeContext);
  return ctx ?? getDefaultBridge();
}
