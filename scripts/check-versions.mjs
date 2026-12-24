// Fails when hard-coded version strings in docs/demo drift from package.json.
// Usage: node scripts/check-versions.mjs   (runs in CI and prepublishOnly)
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const { version } = pkg;
const [major, minor] = version.split(".");

/** [file, required substrings] */
const checks = [
  ["docs/GUIDE.md", [`v${version}`]],
  ["llms.txt", [`v${version}`]],
  ["llms-full.txt", [`v${version}`]],
  ["AGENTS.md", [`v${version}`]],
  ["skills/dom2mcp/SKILL.md", [`v${version}`]],
  ["README.md", [`v${major}.${minor}`]],
  ["SECURITY.md", [`${major}.${minor}.x`]],
  [
    "demo/index.html",
    [`dom2mcp v${version}`, `version: "${version}"`, `esm.sh/dom2mcp@${version}`]
  ],
  ["CHANGELOG.md", [`## [${version}]`]],
  ["server.json", [`"version": "${version}"`]]
];

// Any other dom2mcp@x.y.z / vX.Y.Z pin in these files is stale.
const stalePin = /(?:dom2mcp@|dom2mcp` v|dom2mcp v|\(v)(\d+\.\d+\.\d+)/g;

const problems = [];
for (const [file, required] of checks) {
  const text = readFileSync(new URL(file, root), "utf8");
  for (const needle of required) {
    if (!text.includes(needle)) problems.push(`${file}: missing "${needle}"`);
  }
  if (file === "server.json") {
    const server = JSON.parse(text);
    if (server.version !== version || server.packages?.[0]?.version !== version) {
      problems.push(`server.json: version must be ${version}`);
    }
    // MCP Registry schema (2025-12-11): description is 1-100 characters, and the
    // npm package's mcpName must equal the server name.
    if (typeof server.description !== "string" || server.description.length > 100) {
      problems.push("server.json: description must be at most 100 characters");
    }
    if (server.name !== pkg.mcpName) {
      problems.push(
        `server.json: name "${server.name}" must equal package.json mcpName "${pkg.mcpName}"`
      );
    }
    continue;
  }
  if (file !== "CHANGELOG.md") {
    for (const match of text.matchAll(stalePin)) {
      if (match[1] !== version) problems.push(`${file}: stale version ${match[0]}`);
    }
  }
}

if (problems.length > 0) {
  console.error(`check-versions: FAIL (package.json is ${version})\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`check-versions: OK (${version})`);
