import { describe, expect, it } from "vitest";
import { createAgentBridge, scanDeclarativeTools } from "../index";

describe("1.7.1 fourth review pass: follow-up (declarative)", () => {
  describe("declarative patterns", () => {
    it("P1. patterns read differently under u and v are not advertised", () => {
      document.body.innerHTML = `<form toolname="uv" tooldescription="d">
        <input name="a" pattern="[\\w&&\\d]+" /><input name="b" pattern="[a[b]]" />
        <input name="c" pattern="[a-z]+-[0-9]+" /><input name="d" pattern="\\[x\\]" /></form>`;
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });
      const props = bridge.listTools()[0]!.inputSchema.properties!;
      expect(props.a).not.toHaveProperty("pattern");
      expect(props.b).not.toHaveProperty("pattern");
      expect(props.c!.pattern).toBe("^(?:[a-z]+-[0-9]+)$");
      expect(props.d!.pattern).toBe("^(?:\\[x\\])$");
      stop();
      bridge.destroy();
    });
  });

});
