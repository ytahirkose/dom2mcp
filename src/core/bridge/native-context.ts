import type { NativeModelContext, WebMcpSupportInfo } from "../../types";

export function getNativeModelContextInfo(): {
  mc: NativeModelContext | undefined;
  namespace: "document" | "navigator" | null;
} {
  if (typeof window === "undefined") {
    return { mc: undefined, namespace: null };
  }

  if (typeof document !== "undefined") {
    const doc = document as Document & { modelContext?: NativeModelContext };
    if (doc.modelContext && typeof doc.modelContext === "object") {
      return { mc: doc.modelContext, namespace: "document" };
    }
  }

  if (typeof navigator !== "undefined") {
    const nav = navigator as Navigator & { modelContext?: NativeModelContext };
    if (nav.modelContext && typeof nav.modelContext === "object") {
      return { mc: nav.modelContext, namespace: "navigator" };
    }
  }

  return { mc: undefined, namespace: null };
}

export function safeCallNative(fn: () => unknown, onError?: (error: unknown) => void): void {
  const report = (error: unknown): void => {
    if (!onError) return;
    try {
      onError(error);
    } catch {
      // A throwing error reporter must never break the bridge
    }
  };
  try {
    Promise.resolve(fn()).catch((error: unknown) => {
      // Never allow async native WebMCP rejections to leak unhandled
      report(error);
    });
  } catch (error) {
    // Never allow synchronous experimental browser API errors to break fallback registration
    report(error);
  }
}

const warnedDuplicateNames = new Set<string>();

/**
 * Chrome registers `<form toolname="...">` as a declarative tool by itself, so an
 * imperative `registerTool()` with the same name is rejected (`InvalidStateError`).
 * The agent then sees the form-derived schema instead of the registered one (no
 * Zod schema, annotations or output schema). Warn once per name in that case.
 */
export function warnDeclarativeDuplicate(error: unknown, toolName: string): void {
  if (warnedDuplicateNames.has(toolName)) return;
  const name =
    typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name !== "InvalidStateError" || typeof document === "undefined") return;
  let hasForm = false;
  try {
    hasForm = Array.from(document.querySelectorAll("form[toolname]")).some(
      (form) => form.getAttribute("toolname")?.trim() === toolName
    );
  } catch {
    hasForm = false;
  }
  if (!hasForm) return;
  warnedDuplicateNames.add(toolName);
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(
      `[dom2mcp] Native WebMCP rejected registerTool("${toolName}"): a <form toolname="${toolName}"> is already registered declaratively by the browser, so agents see the form-derived schema. Pass \`declarative: false\` (or \`"auto"\`) to useAgentAction, or remove the form's toolname attribute.`
    );
  }
}

/**
 * Inspects the runtime environment for native Chrome WebMCP
 * (`document.modelContext` first, falling back to `navigator.modelContext`).
 * Safe to call during SSR (`typeof window === "undefined"`).
 */
export function detectWebMcpSupport(): WebMcpSupportInfo {
  if (typeof window === "undefined") {
    return {
      supported: false,
      environment: "ssr",
      namespace: null,
      hasNavigator: false,
      hasDocument: false,
      hasModelContext: false,
      hasRegisterTool: false,
      hasUnregisterTool: false,
      hasProvideContext: false
    };
  }

  const hasNavigator = typeof navigator !== "undefined";
  const hasDocument = typeof document !== "undefined";
  const { mc, namespace } = getNativeModelContextInfo();
  const hasModelContext = Boolean(mc);
  const hasRegisterTool = typeof mc?.registerTool === "function";
  const hasUnregisterTool = typeof mc?.unregisterTool === "function";
  const hasProvideContext = typeof mc?.provideContext === "function";

  return {
    supported: hasModelContext && (hasRegisterTool || hasProvideContext),
    environment: "browser",
    namespace,
    hasNavigator,
    hasDocument,
    hasModelContext,
    hasRegisterTool,
    hasUnregisterTool,
    hasProvideContext
  };
}
