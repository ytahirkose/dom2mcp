import { useEffect, useLayoutEffect, useRef } from "react";
import { useAgentBridge } from "./context";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

/**
 * Publishes live read-only React state into the bridge's `get_page_context` tool
 * and automatically removes the key on unmount.
 */
export function useAgentContext(
  key: string,
  value: unknown,
  description?: string
): void {
  const bridge = useAgentBridge();
  const valueRef = useRef(value);
  const serialized = safeSerializeValue(value);

  useIsomorphicLayoutEffect(() => {
    valueRef.current = value;
  });

  useEffect(() => {
    bridge.setContext(key, valueRef.current, description);
  }, [bridge, key, serialized, description]);

  useEffect(() => {
    return () => {
      bridge.removeContext(key);
    };
  }, [bridge, key]);
}
