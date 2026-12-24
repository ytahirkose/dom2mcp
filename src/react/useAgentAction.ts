import type { FormEvent, FormEventHandler } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import { toJsonSchema } from "../core/schema";
import type {
  AgentCallResult,
  AgentToolHandlerContext,
  AgentToolSchema,
  ConfirmPolicy,
  FormToolAttributes,
  JsonSchemaObject,
  SanitizeOptions
} from "../types";
import { useAgentBridge } from "./context";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface UseAgentActionOptions<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string;
  title?: string;
  description: string;
  inputSchema?: AgentToolSchema;
  outputSchema?: AgentToolSchema;
  handler: (args: TArgs, context: AgentCallContext) => Promise<TResult> | TResult;
  confirm?: ConfirmPolicy;
  destructive?: boolean;
  readOnlyHint?: boolean;
  consequentialHint?: boolean;
  /** See `AgentToolDefinition.untrustedContentHint` (WebMCP `untrustedContentHint`). */
  untrustedContentHint?: boolean;
  /** See `AgentToolDefinition.debugging` (WebMCP `debugging` annotation). */
  debugging?: boolean;
  /** See `AgentToolDefinition.idempotentHint` (MCP annotation). */
  idempotentHint?: boolean;
  /** See `AgentToolDefinition.openWorldHint` (MCP annotation). */
  openWorldHint?: boolean;
  maxCallsPerMinute?: number;
  timeoutMs?: number;
  sanitizeOutput?: boolean | SanitizeOptions;
  /** Declarative WebMCP attribute indicating the agent may auto-submit the form. */
  toolautosubmit?: boolean;
  /**
   * Automatically attaches an `onSubmit` handler to `formProps` that prevents
   * full-page reloads, extracts `FormData`, and invokes the tool handler
   * (including WebMCP declarative `agentInvoked` / `respondWith`). Defaults to `true`.
   */
  autoHandleSubmit?: boolean;
  /**
   * Include the declarative Chrome WebMCP form attributes (`toolname`,
   * `tooldescription`, `toolautosubmit`) in `formProps`. Defaults to `true`.
   * Set to `false` when the tool should only be exposed through imperative
   * `registerTool()` (avoids the browser also registering the `<form>` as a
   * declarative tool with the same name).
   *
   * `"auto"` omits the declarative attributes while native WebMCP
   * (`modelContext.registerTool`) is available — the imperative registration
   * already exposes the tool there, with its full schema and annotations — and
   * includes them otherwise (non-Chrome agents, DOM-reading agents). Server
   * rendering and hydration use the attribute-included form; they are dropped on
   * the client after hydration.
   */
  declarative?: boolean | "auto";
  /**
   * When `false`, the tool is not registered and `formProps` omits all
   * agent-facing attributes (`toolname`, `tooldescription`, `toolautosubmit`,
   * `data-agent-action`). Defaults to `true`.
   */
  enabled?: boolean;
}

export type AgentCallContext = AgentToolHandlerContext;

/**
 * Props to spread onto a `<form>`. Declarative attributes are omitted when the
 * action is disabled (`enabled: false`) or `declarative: false`.
 */
export interface UseAgentActionFormProps extends Partial<FormToolAttributes> {
  onSubmit?: FormEventHandler<HTMLFormElement>;
}

export interface UseAgentActionReturn<TArgs = Record<string, unknown>, TResult = unknown> {
  formProps: UseAgentActionFormProps;
  invoke: (args?: TArgs) => Promise<AgentCallResult<TResult>>;
  isRunning: boolean;
  lastResult: AgentCallResult<TResult> | null;
  lastError: string | null;
  webMcpSupported: boolean;
}

interface WebMcpSubmitLike {
  agentInvoked?: boolean;
  respondWith?: (result: Promise<unknown> | unknown) => void;
}

function isWebMcpSubmitLike(value: unknown): value is WebMcpSubmitLike {
  return (
    typeof value === "object" &&
    value !== null &&
    ("agentInvoked" in value || "respondWith" in value)
  );
}

function safeSerialize(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function coerceFieldValue(
  form: HTMLFormElement,
  key: string,
  rawVal: FormDataEntryValue,
  expectedTypes: unknown[]
): unknown {
  if (typeof rawVal !== "string") {
    return rawVal;
  }

  const control = form.elements?.namedItem?.(key);
  const inputType =
    typeof HTMLInputElement !== "undefined" && control instanceof HTMLInputElement
      ? control.type
      : undefined;
  const hasExplicitValue =
    typeof Element !== "undefined" && control instanceof Element
      ? control.hasAttribute("value")
      : false;

  if (
    inputType === "number" ||
    inputType === "range" ||
    expectedTypes.includes("number") ||
    expectedTypes.includes("integer")
  ) {
    if (rawVal.trim().length > 0) {
      const parsed = Number(rawVal);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }

  if (inputType === "checkbox" && !hasExplicitValue && rawVal === "on") {
    return true;
  }

  if (expectedTypes.includes("boolean")) {
    if (rawVal === "true" || rawVal === "on") return true;
    if (rawVal === "false") return false;
  }

  return rawVal;
}

function isPlainSchema(value: unknown): value is JsonSchemaObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * JSON types a property accepts, through `$ref` and one level of `anyOf` / `oneOf` (nullable and
 * union schemas). Empty when the schema does not say.
 */
function acceptedTypes(
  prop: JsonSchemaObject | undefined,
  root: JsonSchemaObject | undefined
): unknown[] {
  if (!prop) return [];
  const node = resolveLocalRef(prop, root);
  if (node.type !== undefined) return typeList(node.type);
  const types: unknown[] = [];
  for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) {
    const branchTypes = isPlainSchema(branch) ? typeList(resolveLocalRef(branch, root).type) : [];
    if (branchTypes.length === 0) return [];
    types.push(...branchTypes);
  }
  return types;
}

const DATE_INPUT_TYPES = new Set(["date", "time", "month", "week", "datetime-local"]);

/** Whether `""` can be a value of the property, rather than a field that was left empty. */
function acceptsBlank(
  form: HTMLFormElement,
  key: string,
  prop: JsonSchemaObject,
  root: JsonSchemaObject | undefined,
  types: unknown[],
  required: boolean
): boolean {
  if (types.length > 0 && !types.includes("string")) return false;
  // Validation reports a required field that was left empty.
  if (required && !types.includes("null")) return true;
  const control = form.elements?.namedItem?.(key);
  if (control instanceof HTMLInputElement && DATE_INPUT_TYPES.has(control.type)) return false;
  const node = resolveLocalRef(prop, root);
  const branches = [node, ...(node.anyOf ?? []), ...(node.oneOf ?? [])]
    .filter(isPlainSchema)
    .map((branch) => resolveLocalRef(branch, root));
  return !branches.some(
    ({ format, enum: options }) =>
      format !== undefined || (options !== undefined && !options.includes(""))
  );
}

/** Follows a local `$ref` (`#/$defs/Name`) in `root`; anything else is returned as is. */
function resolveLocalRef(
  node: JsonSchemaObject,
  root: JsonSchemaObject | undefined
): JsonSchemaObject {
  let current: unknown = node;
  for (let depth = 0; depth < 8 && isPlainSchema(current); depth += 1) {
    const ref = (current as { $ref?: unknown }).$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/") || !root) break;
    let target: unknown = root;
    for (const raw of ref.slice(2).split("/")) {
      const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      target =
        isPlainSchema(target) && Object.hasOwn(target, segment)
          ? (target as Record<string, unknown>)[segment]
          : undefined;
    }
    if (!isPlainSchema(target)) break;
    current = target;
  }
  return current as JsonSchemaObject;
}

const SCALAR_TYPES = ["string", "number", "integer", "boolean", "object"];

type ArrayShape =
  { kind: "array"; schema: JsonSchemaObject } | { kind: "null" } | { kind: "other" };

const OTHER_SHAPE: ArrayShape = { kind: "other" };
const NULL_SHAPE: ArrayShape = { kind: "null" };

function typeList(type: unknown): unknown[] {
  return Array.isArray(type) ? type : type === undefined ? [] : [type];
}

/**
 * The array schema of a property that only accepts arrays (or `null`):
 * `type: "array"`, `type: ["array", "null"]`, a `$ref` to one, an `allOf` member
 * that requires an array, or an `anyOf`/`oneOf` whose non-null branches all
 * require arrays (`.nullable()`), also combined with `type: "array"`.
 * `undefined` when the property also accepts a scalar (`["string", "array"]`),
 * which keeps the 1.7.0 behaviour (one value stays a scalar). Each schema node is
 * classified once (cycles and nesting deeper than 4 count as "accepts a scalar").
 */
function arrayOnlySchema(
  prop: JsonSchemaObject | undefined,
  root: JsonSchemaObject | undefined
): JsonSchemaObject | undefined {
  if (!prop) return undefined;
  const done = new Map<JsonSchemaObject, ArrayShape>();
  const visiting = new Set<JsonSchemaObject>();
  const classify = (node: JsonSchemaObject, depth: number): ArrayShape => {
    const resolved = resolveLocalRef(node, root);
    const known = done.get(resolved);
    if (known) return known;
    if (depth > 4 || visiting.has(resolved)) return OTHER_SHAPE;
    visiting.add(resolved);
    const shape = classifyNode(resolved, depth);
    visiting.delete(resolved);
    done.set(resolved, shape);
    return shape;
  };
  const classifyNode = (node: JsonSchemaObject, depth: number): ArrayShape => {
    const types = typeList(node.type);
    if (types.length === 1 && types[0] === "null") return NULL_SHAPE;
    // Every constraint below applies to the same value, so any one of them that
    // requires an array makes the property array-only.
    const forcing: JsonSchemaObject[] = [];
    if (types.includes("array") && !types.some((t) => SCALAR_TYPES.includes(t as string))) {
      forcing.push(node);
    }
    if (Array.isArray(node.allOf)) {
      for (const member of node.allOf) {
        if (!isPlainSchema(member)) continue;
        const shape = classify(member, depth + 1);
        if (shape.kind === "array") forcing.push(shape.schema);
      }
    }
    for (const union of [node.anyOf, node.oneOf]) {
      if (!Array.isArray(union)) continue;
      let first: JsonSchemaObject | undefined;
      let arraysOnly = true;
      for (const branch of union) {
        const shape = isPlainSchema(branch) ? classify(branch, depth + 1) : OTHER_SHAPE;
        if (shape.kind === "null") continue;
        if (shape.kind !== "array") {
          arraysOnly = false;
          break;
        }
        if (!first) first = shape.schema;
      }
      if (arraysOnly && first) forcing.push(first);
    }
    if (forcing.length === 0) return OTHER_SHAPE;
    // Item schema: from the node itself when it has `items`, else the first
    // constraint that has them.
    const withItems = isPlainSchema(node.items)
      ? node
      : forcing.find((candidate) => isPlainSchema(candidate.items));
    return { kind: "array", schema: withItems ?? forcing[0]! };
  };
  const shape = classify(prop, 0);
  return shape.kind === "array" ? shape.schema : undefined;
}

function extractFormArgs(
  form: HTMLFormElement | null | undefined,
  rootSchema?: JsonSchemaObject,
  submitter?: unknown
): Record<string, unknown> {
  const schemaProps = rootSchema?.properties;
  if (!form || typeof FormData === "undefined") {
    return {};
  }

  let formData: FormData;
  try {
    formData = new FormData(form);
  } catch {
    return {};
  }
  // The clicked button's `name=value`, as the browser would send it.
  if (
    typeof HTMLButtonElement !== "undefined" &&
    (submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
    submitter.name &&
    submitter.type !== "image" &&
    (!schemaProps || Object.hasOwn(schemaProps, submitter.name))
  ) {
    formData.append(submitter.name, submitter.value);
  }

  const arraySchemas = new Map<string, JsonSchemaObject | undefined>();
  const arraySchemaFor = (key: string): JsonSchemaObject | undefined => {
    if (!arraySchemas.has(key)) {
      const prop = schemaProps && Object.hasOwn(schemaProps, key) ? schemaProps[key] : undefined;
      arraySchemas.set(key, arrayOnlySchema(prop, rootSchema));
    }
    return arraySchemas.get(key);
  };
  const grouped = new Map<string, unknown[]>();
  for (const [key, rawVal] of formData.entries()) {
    const prop = schemaProps && Object.hasOwn(schemaProps, key) ? schemaProps[key] : undefined;
    // For an array-only property each entry is one item: coerce it with the item schema.
    const arraySchema = arraySchemaFor(key);
    const items =
      arraySchema && isPlainSchema(arraySchema.items)
        ? resolveLocalRef(arraySchema.items, rootSchema)
        : undefined;
    const types = acceptedTypes(arraySchema ? items : prop, rootSchema);
    const required = Boolean(rootSchema?.required?.includes(key));
    if (
      typeof rawVal === "string" &&
      rawVal.trim() === "" &&
      prop &&
      !acceptsBlank(form, key, prop, rootSchema, types, required)
    ) {
      // An empty number or date field means "no value", not an invalid one.
      if (types.includes("null") && !arraySchema) grouped.set(key, [null]);
      continue;
    }
    const coerced = coerceFieldValue(form, key, rawVal, types);
    const list = grouped.get(key);
    if (list) {
      list.push(coerced);
    } else {
      grouped.set(key, [coerced]);
    }
  }

  // FormData leaves an unchecked checkbox out; for a boolean property that means `false`.
  for (const [key, prop] of Object.entries(schemaProps ?? {})) {
    if (grouped.has(key) || !acceptedTypes(prop, rootSchema).includes("boolean")) continue;
    const control = form.elements?.namedItem?.(key);
    if (
      control instanceof HTMLInputElement &&
      control.type === "checkbox" &&
      !control.matches(":disabled")
    ) {
      grouped.set(key, [false]);
    }
  }

  const args: Record<string, unknown> = {};
  for (const [key, values] of grouped.entries()) {
    // defineProperty (not `args[key] = ...`) so a control named `__proto__`
    // becomes an own property instead of replacing the object's prototype.
    Object.defineProperty(args, key, {
      // An array-only property stays an array with a single entry (one checked
      // box, one selected option).
      value: values.length === 1 && !arraySchemaFor(key) ? values[0] : values,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return args;
}

/**
 * Registers a React component action as an AI-callable WebMCP + fallback tool.
 * React 19 Compiler compliant (no render-phase ref mutations), updates
 * `isRunning`/`lastResult`/`lastError` even for native WebMCP or `window.__DOM2MCP__`
 * calls, uses a granular `useSyncExternalStore` selector for `webMcpSupported`,
 * and automatically wires `formProps.onSubmit` (supporting `agentInvoked`/`respondWith`).
 */
export function useAgentAction<TArgs = Record<string, unknown>, TResult = unknown>(
  options: UseAgentActionOptions<TArgs, TResult>
): UseAgentActionReturn<TArgs, TResult> {
  const {
    name,
    title,
    description,
    inputSchema,
    outputSchema,
    handler,
    confirm,
    destructive,
    readOnlyHint,
    consequentialHint,
    untrustedContentHint,
    debugging,
    idempotentHint,
    openWorldHint,
    maxCallsPerMinute,
    timeoutMs,
    sanitizeOutput,
    toolautosubmit,
    autoHandleSubmit = true,
    declarative = true,
    enabled = true
  } = options;

  const bridge = useAgentBridge();
  const handlerRef = useRef(handler);
  const schemaRef = useRef(inputSchema);
  const outputSchemaRef = useRef(outputSchema);
  const sanitizeRef = useRef(sanitizeOutput);
  const mountedRef = useRef(true);
  // This component's own registration: another component may use the same tool name.
  const registrationRef = useRef<(() => void) | null>(null);
  const inFlightRef = useRef(0);

  useIsomorphicLayoutEffect(() => {
    handlerRef.current = handler;
    schemaRef.current = inputSchema;
    outputSchemaRef.current = outputSchema;
    sanitizeRef.current = sanitizeOutput;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [isRunning, setIsRunning] = useState(false);
  const [lastResult, setLastResult] = useState<AgentCallResult<TResult> | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  // Counted, so a short call that ends does not hide a longer one that is still running.
  const trackRunning = useCallback((delta: 1 | -1): void => {
    inFlightRef.current += delta;
    if (!mountedRef.current) return;
    setIsRunning(inFlightRef.current > 0);
    if (delta === 1) setLastError(null);
  }, []);

  const getWebMcpSupported = useCallback(() => bridge.getSnapshot().webMcp.supported, [bridge]);
  const getServerWebMcpSupported = useCallback(() => false, []);

  const webMcpSupported = useSyncExternalStore(
    bridge.subscribe,
    getWebMcpSupported,
    getServerWebMcpSupported
  );
  const getNativeRegisterTool = useCallback(
    () => bridge.getSnapshot().webMcp.hasRegisterTool,
    [bridge]
  );
  // Server snapshot is `false`, so SSR output and hydration keep the declarative
  // attributes for `declarative: "auto"`; they are dropped right after hydration.
  const nativeRegisterTool = useSyncExternalStore(
    bridge.subscribe,
    getNativeRegisterTool,
    getServerWebMcpSupported
  );

  const includeDeclarative = declarative === "auto" ? !nativeRegisterTool : declarative !== false;

  const resolvedInputJsonSchema = useMemo(
    () => (inputSchema ? toJsonSchema(inputSchema) : undefined),
    [inputSchema]
  );
  const serializedInputSchema = useMemo(
    () => (resolvedInputJsonSchema ? safeSerialize(resolvedInputJsonSchema) : ""),
    [resolvedInputJsonSchema]
  );
  const serializedOutputSchema = useMemo(
    () => (outputSchema ? safeSerialize(toJsonSchema(outputSchema)) : ""),
    [outputSchema]
  );
  const serializedSanitize = useMemo(() => safeSerialize(sanitizeOutput), [sanitizeOutput]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the serialized schemas/options are the change signal; the values are read from refs
  useEffect(() => {
    if (!enabled) return;
    // Hydration pass of `declarative: "auto"`: the server snapshot keeps the form
    // attributes although native registerTool exists. Registering now would make the
    // browser reject the tool as a duplicate of the declarative <form toolname> (and
    // log the duplicate warning); React re-renders with the client snapshot right
    // after hydration, drops the attributes and this effect registers then.
    if (
      declarative === "auto" &&
      includeDeclarative &&
      bridge.getSnapshot().webMcp.hasRegisterTool
    ) {
      return;
    }

    const unsubscribeResult = bridge.subscribeToolResult(name, (result, registration) => {
      if (!mountedRef.current || registration !== unregisterTool) return;
      setLastResult(result as AgentCallResult<TResult>);
      setLastError(result.ok ? null : (result.error ?? "Tool call failed"));
    });

    const unregisterTool = bridge.registerTool<TArgs, TResult>(
      {
        name,
        title,
        description,
        // Getters: a new schema with the same JSON (e.g. a Zod refinement that closes over props)
        // does not re-register the tool, but must validate the next call.
        get inputSchema() {
          return schemaRef.current;
        },
        get outputSchema() {
          return outputSchemaRef.current;
        },
        confirm,
        destructive,
        readOnlyHint,
        consequentialHint,
        untrustedContentHint,
        debugging,
        idempotentHint,
        openWorldHint,
        maxCallsPerMinute,
        timeoutMs,
        get sanitizeOutput() {
          return sanitizeRef.current;
        },
        handler: async (args, ctx) => {
          trackRunning(1);
          try {
            return await handlerRef.current(args, ctx);
          } finally {
            trackRunning(-1);
          }
        }
      },
      { owner: mountedRef }
    );
    registrationRef.current = unregisterTool;

    return () => {
      registrationRef.current = null;
      unsubscribeResult();
      unregisterTool();
    };
  }, [
    bridge,
    name,
    title,
    description,
    confirm,
    destructive,
    readOnlyHint,
    consequentialHint,
    untrustedContentHint,
    debugging,
    idempotentHint,
    openWorldHint,
    maxCallsPerMinute,
    timeoutMs,
    enabled,
    serializedInputSchema,
    serializedOutputSchema,
    serializedSanitize,
    // Register once `declarative: "auto"` drops the form attributes on the client
    // (after SSR hydration); see the hydration guard above.
    declarative,
    includeDeclarative
  ]);

  const invokeWithSource = useCallback(
    async (
      args?: TArgs,
      source: "react" | "webmcp" = "react"
    ): Promise<AgentCallResult<TResult>> => {
      trackRunning(1);
      try {
        // When the action is disabled the tool is not registered with the
        // bridge, but a human submitting the form (or calling `invoke`) should
        // still run the handler directly instead of getting TOOL_NOT_FOUND.
        if (!enabled && source === "react") {
          const startedAt = Date.now();
          const auditId = `local-${startedAt.toString(36)}`;
          let result: AgentCallResult<TResult>;
          try {
            const data = await handlerRef.current((args ?? {}) as TArgs, {
              toolName: name,
              auditId
            });
            result = { ok: true, data, auditId, durationMs: Date.now() - startedAt };
          } catch (err) {
            result = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              code: "EXECUTION_ERROR",
              auditId,
              durationMs: Date.now() - startedAt
            };
          }
          if (mountedRef.current) {
            setLastResult(result);
            setLastError(result.ok ? null : (result.error ?? "Tool call failed"));
          }
          return result;
        }
        const registration = registrationRef.current;
        const result = registration
          ? await bridge.callRegistration<TResult>(name, registration, args ?? {}, { source })
          : await bridge.callTool<TResult>(name, args ?? {}, { source });
        if (mountedRef.current) {
          setLastResult(result);
          setLastError(result.ok ? null : (result.error ?? "Tool call failed"));
        }
        return result;
      } finally {
        trackRunning(-1);
      }
    },
    [bridge, name, enabled, trackRunning]
  );

  const invoke = useCallback(
    (args?: TArgs): Promise<AgentCallResult<TResult>> => invokeWithSource(args, "react"),
    [invokeWithSource]
  );

  const handleSubmit = useCallback<FormEventHandler<HTMLFormElement>>(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();

      const nativeEvent = (event as { nativeEvent?: unknown }).nativeEvent;
      const webMcpEvent = isWebMcpSubmitLike(event)
        ? event
        : isWebMcpSubmitLike(nativeEvent)
          ? nativeEvent
          : undefined;
      const isAgentInvoked = Boolean(webMcpEvent?.agentInvoked);

      const args = extractFormArgs(
        event.currentTarget,
        resolvedInputJsonSchema,
        (nativeEvent as SubmitEvent | undefined)?.submitter
      ) as TArgs;

      const callPromise = invokeWithSource(args, isAgentInvoked ? "webmcp" : "react");

      if (isAgentInvoked && typeof webMcpEvent?.respondWith === "function") {
        webMcpEvent.respondWith(
          callPromise.then((res) => {
            if (!res.ok) {
              throw new Error(res.error ?? "Tool execution failed");
            }
            return res.data;
          })
        );
      } else {
        void callPromise;
      }
    },
    [invokeWithSource, resolvedInputJsonSchema]
  );

  const formProps = useMemo<UseAgentActionFormProps>(() => {
    let attrs: UseAgentActionFormProps = {};
    if (enabled) {
      const all = bridge.getFormAttributes(name, description, { toolautosubmit });
      attrs = includeDeclarative ? all : { "data-agent-action": all["data-agent-action"] };
    }
    return autoHandleSubmit ? { ...attrs, onSubmit: handleSubmit } : attrs;
  }, [
    bridge,
    name,
    description,
    toolautosubmit,
    autoHandleSubmit,
    includeDeclarative,
    enabled,
    handleSubmit
  ]);

  return {
    formProps,
    invoke,
    isRunning,
    lastResult,
    lastError,
    webMcpSupported
  };
}
