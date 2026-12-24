// Post-build smoke test for the published entry points. Runs on every supported
// Node version in CI (including versions too old for the test runner).
// Usage: npm run build && npm run smoke
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const fail = (msg) => {
  console.error(`smoke: FAIL - ${msg}`);
  process.exit(1);
};

// 1. The entry points resolve through the package "exports" map, for import and for require().
//    (The package is ESM only; Node 22.12+ can load it with require().)
const esm = await import("dom2mcp");
const cjs = require("dom2mcp");
for (const name of [
  "createAgentBridge",
  "sanitizeAgentOutput",
  "createVercelAITools",
  "scanDeclarativeTools"
]) {
  if (typeof esm[name] !== "function") fail(`ESM export ${name} missing`);
  if (typeof cjs[name] !== "function") fail(`require() export ${name} missing`);
}
const esmPw = await import("dom2mcp/playwright");
const cjsPw = require("dom2mcp/playwright");
if (typeof esmPw.callPageTool !== "function" || typeof cjsPw.callPageTool !== "function") {
  fail("dom2mcp/playwright exports missing");
}

const esmReact = await import("dom2mcp/react");
const cjsReact = require("dom2mcp/react");
if (cjs.getDefaultBridge !== esm.getDefaultBridge) fail("import and require() load two copies");
if (
  typeof esmReact.useAgentAction !== "function" ||
  typeof cjsReact.useAgentAction !== "function"
) {
  fail("dom2mcp/react exports missing");
}

if (esmReact.AgentGuard.name !== "AgentGuard") fail("component names are lost");

// 2. The core works without a DOM (SSR / Node).
const bridge = cjs.createAgentBridge({ exposeGlobal: false });
bridge.registerTool({ name: "echo", description: "Echo", handler: (args) => args });
const res = await bridge.callTool("echo", { a: 1 });
if (!res.ok || res.data.a !== 1) fail("bridge.callTool echo failed");
if (cjs.detectWebMcpSupport().environment !== "ssr") fail("expected ssr environment");

// 3. Validation: async Zod refinements and the ReDoS pattern guard.
const { z } = require("zod");
const asyncSchema = z.object({
  q: z.string().refine(async (v) => v.length > 1, { message: "too short" })
});
if (!(await cjs.validateArgs(asyncSchema, { q: "ok" })).success)
  fail("async Zod refinement rejected valid input");
if ((await esm.validateArgs(asyncSchema, { q: "x" })).success)
  fail("async Zod refinement accepted invalid input");
const redosStarted = Date.now();
const redos = await cjs.validateArgs(
  { type: "object", properties: { v: { type: "string", pattern: "^(a|a)*$" } } },
  { v: `${"a".repeat(40)}!` }
);
if (redos.success || Date.now() - redosStarted > 500)
  fail("ReDoS-prone pattern was not rejected quickly");
const redosF = await esm.validateArgs(
  { type: "object", properties: { v: { type: "string", pattern: "^(\\f|\\s)*$" } } },
  { v: `${"\f".repeat(40)}!` }
);
if (redosF.success || Date.now() - redosStarted > 500)
  fail("ReDoS-prone \\f pattern was not rejected quickly");
const redosBounded = await cjs.validateArgs(
  { type: "object", properties: { v: { type: "string", pattern: "^(a+){2,100}b$" } } },
  { v: "a".repeat(40) }
);
if (redosBounded.success || Date.now() - redosStarted > 500)
  fail("ReDoS-prone bounded repeat was not rejected quickly");
const disjoint = await esm.validateArgs(
  { type: "object", properties: { v: { type: "string", pattern: "^([a-z]|[0-9])+$" } } },
  { v: "abc123" }
);
if (!disjoint.success) fail("disjoint class alternation was rejected");
const redosSequence = await esm.validateArgs(
  {
    type: "object",
    properties: { v: { type: "string", pattern: "^(a|a){10}(a|a){10}(a|a){8}$" } }
  },
  { v: "a".repeat(28) + "!" }
);
if (redosSequence.success || Date.now() - redosStarted > 1000)
  fail("ReDoS-prone sequence was not rejected quickly");
const delimited = await cjs.validateArgs(
  { type: "object", properties: { v: { type: "string", pattern: "^(\\d+\\.){3}\\d+$" } } },
  { v: "192.168.0.1" }
);
if (!delimited.success) fail("delimited repeat (\\d+\\.){3}\\d+ was rejected");
const tempered = await esm.validateArgs(
  { type: "object", properties: { v: { type: "string", pattern: "^(?:(?!.*.*b).)*$" } } },
  { v: "a".repeat(4000) }
);
if (tempered.success || Date.now() - redosStarted > 1500)
  fail("lookaround in a loop was not length-gated");
const backref = await cjs.validateArgs(
  {
    type: "object",
    properties: {
      v: { type: "string", pattern: "^(?:[0-9a-f]{2}([-:]))([0-9a-f]{2}\\1){6}[0-9a-f]{2}$" }
    }
  },
  { v: "01:23:45:67:89:ab:cd:ef" }
);
if (!backref.success) fail("backreference MAC pattern was rejected");
const scrubbed = cjs.sanitizeAgentOutput({
  password: "p",
  html: "<scr\u200Bipt>x</script>[a](java&#115;cript:x)"
});
if (scrubbed.password !== "[REDACTED]" || /script|javascript/i.test(scrubbed.html))
  fail("sanitizer regression");

// 4. CLI stdio MCP server (no browser): concurrent ping while a tool call is pending.
const { PassThrough } = await import("node:stream");
const cli = await import("../dist/cli.js");
const pageBridge = cjs.createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
let release;
pageBridge.registerTool({
  name: "slow",
  description: "Slow",
  handler: () =>
    new Promise((resolve) => {
      release = () => resolve({ done: true });
    })
});
const fakePage = {
  async evaluate(fn, arg) {
    globalThis.window = {
      __DOM2MCP__: {
        listTools: () => pageBridge.listTools(),
        callTool: (n, a, o) => pageBridge.callTool(n, a, o),
        getContext: () => ({}),
        whenReady: async () => undefined
      }
    };
    try {
      return await fn(arg);
    } finally {
      delete globalThis.window;
    }
  }
};
const server = cli.createDom2McpServer({ page: fakePage });
const stdin = new PassThrough();
const stdout = new PassThrough();
const replies = [];
stdout.on("data", (chunk) => {
  for (const line of String(chunk).split("\n").filter(Boolean)) replies.push(JSON.parse(line));
});
server.startStdio(stdin, stdout);
const send = (msg) => stdin.write(`${JSON.stringify(msg)}\n`);
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {} } });
send({ jsonrpc: "2.0", id: 3, method: "ping" });
await tick();
if (!replies.some((r) => r.id === 3) || replies.some((r) => r.id === 2))
  fail("ping blocked by a pending tools/call");
if (replies.find((r) => r.id === 1)?.result?.protocolVersion !== "2025-11-25")
  fail("MCP initialize failed");
release();
await tick();
if (!replies.find((r) => r.id === 2)?.result?.structuredContent?.done)
  fail("tools/call result missing");
send({
  jsonrpc: "2.0",
  id: 4,
  method: "server/discover",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
});
await tick();
if (!replies.find((r) => r.id === 4)?.result?.supportedVersions?.includes("2026-07-28"))
  fail("server/discover failed");
stdin.end();
await server.close();
pageBridge.destroy();

// 5. CLI binary reports the package version.
const out = execFileSync(
  process.execPath,
  [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "--version"],
  {
    encoding: "utf8"
  }
).trim();
if (out !== `dom2mcp v${pkg.version}`) fail(`CLI --version printed "${out}"`);

console.log(`smoke: OK (node ${process.version}, dom2mcp ${pkg.version})`);
