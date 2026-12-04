import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  AgentCallResult,
  AgentToolHandlerContext,
  AgentToolSchema,
  ConfirmPolicy,
  FormToolAttributes,
  SanitizeOptions
} from "../types";
import { SSR_BRIDGE_SNAPSHOT, useAgentBridge } from "./context";

export interface UseAgentActionOptions<
  TArgs = Record<string, unknown>,
  TResult = unknown
> {
  name: string;
  description: string;
  inputSchema?: AgentToolSchema;
  handler: (args: TArgs, context: AgentCallContext) => Promise<TResult> | TResult;
  confirm?: ConfirmPolicy;
  destructive?: boolean;
  readOnlyHint?: boolean;
  maxCallsPerMinute?: number;
  timeoutMs?: number;
  sanitizeOutput?: boolean | SanitizeOptions;
  enabled?: boolean;
}

export type AgentCallContext = AgentToolHandlerContext;

export interface UseAgentActionReturn<
  TArgs = Record<string, unknown>,
  TResult = unknown
> {
  formProps: FormToolAttributes;
  invoke: (args?: TArgs) => Promise<AgentCallResult<TResult>>;
  isRunning: boolean;
  lastResult: AgentCallResult<TResult> | null;
  lastError: string | null;
  webMcpSupported: boolean;
}

const getServerSnapshot = () => SSR_BRIDGE_SNAPSHOT;

/**
 * Registers a React component action as an AI-callable WebMCP + fallback tool.
 * Keeps `handler` and `inputSchema` in stable refs to avoid re-registration churn across renders.
 */
export function useAgentAction<
  TArgs = Record<string, unknown>,
  TResult = unknown
>(
  options: UseAgentActionOptions<TArgs, TResult>
): UseAgentActionReturn<TArgs, TResult> {
  const {
    name,
    description,
    inputSchema,
    handler,
    confirm,
    destructive,
    readOnlyHint,
    maxCallsPerMinute,
    timeoutMs,
    sanitizeOutput,
    enabled = true
  } = options;

  const bridge = useAgentBridge();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const schemaRef = useRef(inputSchema);
  schemaRef.current = inputSchema;

  const sanitizeRef = useRef(sanitizeOutput);
  sanitizeRef.current = sanitizeOutput;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [isRunning, setIsRunning] = useState(false);
  const [lastResult, setLastResult] = useState<AgentCallResult<TResult> | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const snapshot = useSyncExternalStore(
    bridge.subscribe,
    bridge.getSnapshot,
    getServerSnapshot
  );

  useEffect(() => {
    if (!enabled) return;

    const unregister = bridge.registerTool<TArgs, TResult>({
      name,
      description,
      inputSchema: schemaRef.current,
      confirm,
      destructive,
      readOnlyHint,
      maxCallsPerMinute,
      timeoutMs,
      sanitizeOutput: sanitizeRef.current,
      handler: (args, ctx) => handlerRef.current(args, ctx)
    });

    return unregister;
  }, [
    bridge,
    name,
    description,
    confirm,
    destructive,
    readOnlyHint,
    maxCallsPerMinute,
    timeoutMs,
    enabled
  ]);

  const formProps = useMemo(
    () => bridge.getFormAttributes(name, description),
    [bridge, name, description]
  );

  const invoke = useCallback(
    async (args?: TArgs): Promise<AgentCallResult<TResult>> => {
      if (mountedRef.current) {
        setIsRunning(true);
        setLastError(null);
      }
      try {
        const result = await bridge.callTool<TResult>(name, args ?? {}, {
          source: "react"
        });
        if (mountedRef.current) {
          setLastResult(result);
          setLastError(result.ok ? null : (result.error ?? "Tool call failed"));
        }
        return result;
      } finally {
        if (mountedRef.current) {
          setIsRunning(false);
        }
      }
    },
    [bridge, name]
  );

  return {
    formProps,
    invoke,
    isRunning,
    lastResult,
    lastError,
    webMcpSupported: snapshot.webMcp.supported
  };
}
