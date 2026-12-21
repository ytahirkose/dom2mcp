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

// 1. ESM and CJS entry points resolve through the package "exports" map.
const esm = await import("dom2mcp");
const cjs = require("dom2mcp");
for (const name of ["createAgentBridge", "sanitizeAgentOutput", "createVercelAITools", "scanDeclarativeTools"]) {
  if (typeof esm[name] !== "function") fail(`ESM export ${name} missing`);
  if (typeof cjs[name] !== "function") fail(`CJS export ${name} missing`);
}
const esmPw = await import("dom2mcp/playwright");
const cjsPw = require("dom2mcp/playwright");
if (typeof esmPw.callPageTool !== "function" || typeof cjsPw.callPageTool !== "function") {
  fail("dom2mcp/playwright exports missing");
}

const esmReact = await import("dom2mcp/react");
const cjsReact = require("dom2mcp/react");
if (typeof esmReact.useAgentAction !== "function" || typeof cjsReact.useAgentAction !== "function") {
  fail("dom2mcp/react exports missing");
}

// 2. The core works without a DOM (SSR / Node).
const bridge = cjs.createAgentBridge({ exposeGlobal: false });
bridge.registerTool({ name: "echo", description: "Echo", handler: (args) => args });
const res = await bridge.callTool("echo", { a: 1 });
if (!res.ok || res.data.a !== 1) fail("bridge.callTool echo failed");
if (cjs.detectWebMcpSupport().environment !== "ssr") fail("expected ssr environment");

// 3. CLI binary reports the package version.
const out = execFileSync(process.execPath, [fileURLToPath(new URL("../dist/cli.cjs", import.meta.url)), "--version"], {
  encoding: "utf8"
}).trim();
if (out !== `dom2mcp v${pkg.version}`) fail(`CLI --version printed "${out}"`);

console.log(`smoke: OK (node ${process.version}, dom2mcp ${pkg.version})`);
