import { useEffect, useLayoutEffect, useRef } from "react";
import type { AgentBridge } from "../core/bridge";
import { useAgentBridge } from "./context";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function safeSerializeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    // A repeated object becomes a reference to its first occurrence. That handles cycles, and the
    // key still changes when e.g. `{ users, selected: users[i] }` selects another user.
    const seen = new Map<object, number>();
    return JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === "object" && val !== null) {
        const first = seen.get(val);
        if (first !== undefined) return `[Ref ${first}]`;
        seen.set(val, seen.size);
      }
      if (typeof val === "bigint") return val.toString();
      if (val instanceof Map) {
        return { __dom2mcp_type: "Map", entries: Array.from(val.entries()) };
      }
      if (val instanceof Set) {
        return { __dom2mcp_type: "Set", values: Array.from(val.values()) };
      }
      return val;
    });
  } catch {
    return String(value);
  }
}

function ownEntry(bridge: AgentBridge, key: string): unknown {
  const all = bridge.getContext();
  return Object.hasOwn(all, key) ? all[key] : undefined;
}

/**
 * Publishes live read-only React state into the bridge's `get_page_context` tool
 * and automatically removes the key on unmount.
 */
export function useAgentContext(key: string, value: unknown, description?: string): void {
  const bridge = useAgentBridge();
  const valueRef = useRef(value);
  /** The entry this component published last; another one may use the same key. */
  const publishedRef = useRef<unknown>(undefined);
  const serialized = safeSerializeValue(value);

  useIsomorphicLayoutEffect(() => {
    valueRef.current = value;
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `serialized` is the change signal; the value itself is read from the ref
  useEffect(() => {
    bridge.setContext(key, valueRef.current, description);
    publishedRef.current = ownEntry(bridge, key);
  }, [bridge, key, serialized, description]);

  useEffect(() => {
    return () => {
      if (ownEntry(bridge, key) === publishedRef.current) bridge.removeContext(key);
    };
  }, [bridge, key]);
}
