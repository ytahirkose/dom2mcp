import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentBridge, detectWebMcpSupport } from "../index";
import { AgentGuard, AgentProvider, AgentXRay, useAgentAction, useAgentContext } from "../react";

describe("server rendering", () => {
  it("is 100% SSR-safe during React renderToString and in non-window environments", () => {
    function SsrApp() {
      const { formProps, webMcpSupported } = useAgentAction({
        name: "ssr_action",
        description: "SSR action",
        handler: () => "ok"
      });
      useAgentContext("theme", "dark");

      return (
        <div>
          <form {...formProps} data-webp-supported={String(webMcpSupported)}>
            <button type="submit">Go</button>
          </form>
          <AgentGuard />
          <AgentXRay defaultOpen />
        </div>
      );
    }

    const html = renderToString(
      <AgentProvider>
        <SsrApp />
      </AgentProvider>
    );

    expect(html).toContain('toolname="ssr_action"');
    expect(html).toContain('tooldescription="SSR action"');
    expect(html).toContain('data-agent-action="ssr_action"');
    expect(html).toContain("AgentXRay");

    const originalWindow = globalThis.window;
    vi.stubGlobal("window", undefined);
    try {
      expect(detectWebMcpSupport()).toEqual({
        supported: false,
        environment: "ssr",
        namespace: null,
        hasNavigator: false,
        hasDocument: false,
        hasModelContext: false,
        hasRegisterTool: false,
        hasUnregisterTool: false,
        hasProvideContext: false
      });
      const ssrBridge = new AgentBridge();
      expect(ssrBridge.listTools()).toEqual([]);
      ssrBridge.destroy();
    } finally {
      vi.stubGlobal("window", originalWindow);
    }
  });
});
