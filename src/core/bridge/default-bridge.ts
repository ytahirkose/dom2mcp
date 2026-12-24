import type { AgentBridgeOptions } from "../../types";
import { AgentBridge } from "./agent-bridge";

/**
 * Creates a new `AgentBridge` instance.
 */
export function createAgentBridge(options?: AgentBridgeOptions): AgentBridge {
  return new AgentBridge(options);
}

let defaultBridgeInstance: AgentBridge | null = null;

/**
 * Returns the shared default `AgentBridge` singleton (lazily initialized, SSR-safe).
 */
export function getDefaultBridge(): AgentBridge {
  if (!defaultBridgeInstance) {
    defaultBridgeInstance = new AgentBridge();
  }
  return defaultBridgeInstance;
}
