# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.4] - 2026-12-25

### Security
- An unknown `confirm` or `defaultConfirm` value, which plain JavaScript can pass (`confirm: true`), now asks for approval and logs a warning. Before, it switched approval off, also for destructive tools. `false` still means `"never"`.
- The new GitHub installation tokens (`ghs_` followed by a JWT, also used for `GITHUB_TOKEN` in Actions) are redacted.
- Checking a value against a JSON Schema stops after 2 seconds and refuses the value. With nested `$ref`s, a page could block the MCP server with its `outputSchema`, so that it no longer answered or reacted to `SIGTERM`.
- When a `pattern` inside `not`, `if` or `oneOf` is refused by the ReDoS guard, the value is refused too. It used to count as "no match", so `not` let the value through.
- Keys of Hugging Face, SendGrid, DigitalOcean and Supabase are redacted in text.
- The CLI no longer prints the user name and password of `<url>` in messages, MCP errors and `list` output.

### Fixed
- The Docker image builds again. `NODE_ENV=production` made `npm ci` leave out the build tools.
- `$ref`s to an `$anchor` or `$id` are looked up once per validation instead of once per value.
- `getPageContext()` returns `{}` when the page returns nothing.

### Documentation
- Shorter README, guide and agent files.

## [3.0.3] - 2026-12-25

### Fixed
- `scanDeclarativeTools({ observe: true })` updates the tool when a control outside the form (`<input form="id">`) is added, removed or moved to another form, or when the form's `id` changes. Before, the agent still saw the old parameters, and a required one that was gone made every call fail.

## [3.0.2] - 2026-12-25

### Documentation
- Streamlined `README.md` for concise scannability.

## [3.0.1] - 2026-12-25

### Fixed
- `scanDeclarativeTools({ observe: true })` now rescans schemas when external form-associated controls (`form="<id>"`) change.
- Sanitized and capped client-supplied `uri` values (128 chars) in `resources/read` JSON-RPC error responses.
- Included `server.json` in `package.json` `files`, added `TOOL_UNREGISTERED` to `llms.txt`, and updated `README.md` with absolute GitHub URLs and concise highlights.

## [3.0.0] - 2026-12-25

The API is unchanged; only the module format is not.

### Changed
- **The package is ESM only.** `import` works as before, in every bundler and in Node, and so does `npx dom2mcp`. `require("dom2mcp")` also still works in Node, because Node >= 22.12 can load ES modules with `require()`; TypeScript needs `module: "nodenext"` (5.8+) or a bundler setting for that. Tools that transform everything to CommonJS, such as Jest without ESM support, have to transpile this package or stay on `2.x`.
- There is one copy of the code now. Before, an app that loaded the package with both `import` and `require()` got two default bridges, and tools registered on one were missing on the other.
- The CLI file is `dist/cli.js` (was `dist/cli.cjs`). Use the `dom2mcp` command rather than the path.
- The files are minified and the package has no source maps: 125 kB instead of 605 kB to download.

## [2.0.1] - 2026-12-25

### Security
- **`<AgentGuard />` cut off long arguments at the right edge**, so a user could approve text without seeing the end of it (it was only reachable by scrolling sideways). Long lines now wrap.

### Fixed
- The Approve and Reject buttons are 44 px high, a comfortable touch target.

## [2.0.0] - 2026-12-24

A full audit of the package. Most apps upgrade without code changes; see "Changed" for what can break.

### Security
- **A script on the page could switch off human approval.** `window.__DOM2MCP__.listTools()` returned the bridge's own objects, so `listTools()[0].confirm = "never"` (or a changed `inputSchema`) took effect. The bridge now hands out deeply frozen copies.
- **Arguments could change after approval.** The bridge kept the caller's object while a prompt was open; changing it, or using getters or non-enumerable properties, made the tool run with something else than what was validated and shown. Arguments are now copied once, before validation; calls from the page or the browser's agent are reduced to JSON.
- **`getContext()` and `readResource()` leaked values that `get_page_context` redacts**, because the key (`sessionToken`) was not considered.
- **A double click on Approve could approve two queued requests.** Every request now gets its own prompt, and one that directly follows another ignores clicks for half a second.
- **Chrome submitted declarative forms without asking.** With `scanDeclarativeTools({ confirm: "always" })`, a submit by the browser's own agent is now held until a person approves it.
- `scanDeclarativeTools` no longer lets agents set read-only fields or fields in a disabled `<fieldset>`, and keeps password values out of results, prompts and the audit log.
- Approving a call whose tool has been unregistered, or taken over by another component, in the meantime no longer runs it (`TOOL_UNREGISTERED`), and one call can open only one prompt.

- **CLI: any local process could take over the page** through the debugging port; the browser is now controlled over a pipe. The Chrome sandbox, which was switched off on Linux and with Playwright, stays on.
- **CLI: a redirect could send tool arguments to another origin.** Tools are refused unless the page is on the origin of `<url>` or one given with `--allow-origin`.
- CLI: pages can no longer write to the user's Downloads folder, print terminal escape sequences through `list`, or exhaust memory with huge results.
- The approval prompt shows every argument the schema declares before anything else, so long fillers or a colliding key (`amount<script></script>`) cannot hide or replace the real value. What does not fit is listed (`PendingApproval.omittedArgs`).
- **ReDoS guard:** patterns such as `\s*.{0,200}$` could block the page for seconds. Bounded repeats now count, lookbehinds are followed, and the patterns of one call share a budget.
- More secrets are redacted (`DBPassword`, `accesstoken`, `ASIA…`, `glpat-`, `npm_`, `whsec_`, JSON passwords in text) and more invisible characters removed, also in keys.

### Added
- **MCP `2026-07-28`** (`server/discover`, per-request `_meta`, cache hints), next to the handshake-based versions, and JSON-RPC batches for `2025-03-26`.
- CLI options `--headed` (approve guarded tools in a visible window), `--allow-origin` and `--no-sandbox`.
- Standard Schemas that are functions (ArkType, Effect).
- JSON Schema: `not`, `if`/`then`/`else`, `contains`, `propertyNames`, `min`/`maxProperties`, `dependentRequired`, `dependentSchemas`, `$anchor` and local `$id` are enforced. They were silently ignored; keywords that still are log a warning in development.

### Changed
- **CLI: redirects to another origin are refused**, also `http` to `https`, `example.com` to `www.example.com` and `localhost` to `127.0.0.1`. Use the final address, or `--allow-origin <origin>`.
- **CLI: the browser sandbox is on by default.** Containers that run as root usually need `--no-sandbox`.
- **Node >= 22.12** (Node 18 and 20 are end of life). Only the CLI, SSR and Playwright run in Node; browser support is unchanged.
- **Registering a tool name twice** no longer replaces the first registration for good: the newest one is used, and the earlier one comes back when it is unregistered. `invoke()` and `formProps` always run the handler of their own component.
- `<AgentGuard />` is a native modal `<dialog>`: usable above an application dialog that is already open, scrollable on small screens. Focus starts on Reject.
- `useAgentAction` forms: an optional number, date, enum or `format` field that is left blank is omitted instead of failing validation, an unchecked boolean checkbox is sent as `false`, and the pressed button's `name`/`value` is included.
- JSON Schema: `minLength` / `maxLength` count code points, a broken local `$ref` or an empty `anyOf` / `oneOf` refuses every input, and some regexes get a lower length limit.
- `toJsonSchema()` returns a new object, and a validator that returns `undefined` yields `undefined` instead of the raw input.
- `sanitizeAgentOutput`: two keys that become equal after cleaning are kept apart with a suffix.
- CLI: `list` and `call` exit with 1 when the page cannot be loaded; an unknown tool is a JSON-RPC error (`-32602`); closing stdin ends the server within 1.5 s.
- `toolautosubmit` accepts `""`, `"true"` or `"false"` in JSX. React never wrote the boolean shorthand to the page.
- New `reason: "submit_disabled"` when every submit button of a declarative form is still disabled a second after filling it.
- `sanitizeOutput.redactKeys` of a tool are added to the bridge's `redactKeys` instead of replacing them.

### Fixed
- **A completed action could be reported as failed** (inviting the agent to run it again) when a listener or a getter in the result threw.
- Declarative forms: controlled React checkboxes and radios are really updated; inputs that a framework replaced since the scan are filled; buttons outside the form (`form="id"`) are used; one form with a field named like a form method (`getAttribute`) no longer breaks the whole scan.
- **CLI: a crashed browser, an `alert()` or a page that never finishes loading blocked the server.** It now reconnects, dismisses dialogs, and uses the bridge as soon as it appears. Cancelling a running call aborts it in the page, and killing the process leaves no browser behind.
- CLI: one malformed tool no longer makes MCP clients reject the whole list, and results are checked against `outputSchema`.
- Recursive `oneOf` schemas took exponential time.
- `sanitizeAgentOutput` no longer redacts `token_count`, `nextPageToken` and similar, or breaks joined emoji and Persian text.
- `useAgentAction`: `isRunning` stays true until the last overlapping call ends, and refinements see the latest props.
- `useAgentContext`: unmounting a component no longer removes a key that another one has set.
- `toJsonSchema`: nested recursive Zod v4 schemas pointed to the wrong definition.
- A native registration that Chrome rejected as a duplicate is retried when the other tool goes away.
- An invalid per-call `timeoutMs` no longer disables the tool's own timeout.

### Internal
- The code is split into small modules, built with tsdown (tsup is no longer maintained) and TypeScript 7, and checked with Biome instead of ESLint. Still no runtime dependencies.

## [1.7.3] - 2026-12-24

### Security
- **`sanitizeAgentOutput`: Markdown inside a quoted attribute could still become an event handler.** In `<div title="`, blank line, `[a](x/onclick=…)">`, a Markdown renderer with HTML enabled ends the HTML block at the blank line; the quote of the generated `href` then closes `title`. Line breaks in quoted attribute values are now written as `&#10;`, which the browser reads as the same value. Output rendered as plain HTML was not affected.
- **The approval prompt says when it does not show everything.** Arguments are shortened and redacted for display, without a hint that the tool receives more. `<AgentGuard />` now shows a note, and `PendingApproval` has `argsAltered: true` for custom prompts.

### Fixed
- **`useAgentContext` published stale state when an object appeared twice in the value**, e.g. `{ users, selected: users[i] }`: selecting another user did not update the context.
- `multipleOf` rejected valid large decimals (`1234567.89` with `0.01`).
- `validateArgs` applies local `$ref`s (`#/$defs/…`), `patternProperties` and boolean property schemas (`{ secret: false }`), which it ignored. Arguments that break such a rule are now refused, also when they are nested too deeply to check.
- Declarative forms: a value the browser discards (`"24/12/2026"` in a date input) is reported as an error; it was submitted empty and reported as applied.
- `toJsonSchema`: a nullable Zod v3 enum or literal advertises `null` as allowed.

### Performance
- `uniqueItems` takes linear time (30,000 items blocked the page for over a second).

## [1.7.2] - 2026-12-24

### Security
- **`sanitizeAgentOutput`: a block-quote marker inside an HTML tag hid event handlers and script URLs.** In `> <img src=x` followed by a line `> onerror=alert(1) >`, the scrubber read the `>` of the second line as the end of the tag, as a browser does. A Markdown renderer with HTML enabled removes that `>` first, so the handler (or `href=javascript:`) became live. A tag whose closing `>` starts a line is now closed on the line before (`<img src=x\n>` becomes `<img src=x>`, the same HTML), so what follows stays text. Output rendered as plain HTML was not affected.

## [1.7.1] - 2026-12-24

### Security
- **ReDoS guard and regex modifiers**: inside `(?s:...)`, `.` also matches line terminators, but the guard analysed it as "any character except a line terminator". `^(?s:(.|\n)*)y$` was accepted and backtracked exponentially on engines that support modifiers (Chrome 125+, Node 23+; 24 newlines took 115 ms, doubling with each one). The guard now follows `(?s:...)` and `(?m:...)` (where `^` is a line start, not an anchor) exactly.
- **`sanitizeAgentOutput` CPU use on page-supplied output**: several steps were quadratic or worse in the input size:
  - sensitive-key matching was cubic in the number of words in a key (an 8,000-character key took 34 s);
  - the JWT detector restarted at every `-` (`"eyJ-"` repeated over 200 KB took 17 s);
  - unterminated `<!--` (400 KB: 14 s), unclosed `<script>` blocks and nested `<scr<script>ipt>` were also slow;
  - Markdown destinations rescanned to the end of the text from every `](<` (200 KB: 4 s);
  - typed arrays and Buffers were fully expanded before the output budget applied (20 MB: 5 s).
  All of these are now linear. Every regex and loop in the sanitizer was measured at 50/100/200/400 KB: under 1 s at 400 KB even with the output limits off, roughly doubling with the size. JWT matches are the same as in 1.7.0, including tokens right after `-`.
- **`sanitizeAgentOutput` HTML scrubbing** now follows how the browser tokenizes HTML:
  - Start tags are read with the browser's rules: tag names such as `<my_el>`, `<` in unquoted values, and quotes in attribute names.
  - `<` and `>` inside a tag, apart from the opening `<`, are written as `&lt;` / `&gt;`. The browser reads the same values, so a quoted value cannot end a bogus comment (`<?x ...`) or a raw-text element (`<xmp>`, `<textarea>`, `<title>`) early.
  - A tag that is never closed (no `>`, or an unclosed quote) is not always dropped by the browser: inside `<title>`, a comment or CDATA it is plain text and the next tag is live. From such a tag on, every `<` that could start markup is escaped.
  - Removing an attribute never joins its neighbours. `<img o onx=""nerror=...>` used to become `<img onerror=...>`.
  - Attribute scrubbing is the last step. Markdown blocking, secret redaction and a custom `redactedPlaceholder` can no longer move a tag boundary after the scrub. Examples: `<img x=](<javascript:> ...>`, a PEM block spanning two tags, and `sk-...(javascript:...)` becoming `[REDACTED](javascript:...)`.
  - Truncation never leaves half a tag.
  - Object keys and `RegExp` sources are scrubbed like string values.
  - SVG `<set>`/`<animate>` `to`/`from`/`by`/`values` are checked for script URLs. `values` is decoded before it is split, so `&#59;` counts as `;`.
  - Also checked: Markdown autolinks (`<javascript:...>`), backslash-escaped schemes (`[x](javascript\:...)`), and reference definitions inside block quotes or list items (`> [x]: javascript:...`).
  - Markdown destinations: the start of the destination after every `](` and `]:` is checked on its own, so it no longer depends on how the rest of the link parses. This covers an escaped `\<` inside `<...>`, nested or overlapping links (`a]([x](javascript&colon;...)`) and escaped brackets in labels (`[a\]b]: ...`); the last two were already exploitable in 1.7.0. So was a destination after a CRLF or CR line break, or behind a block-quote marker on the next line (`> [x]:` then `> javascript:...`). A blocked destination becomes `#blocked ` followed by the old text, which is no longer a link.
  - Redaction, Markdown blocking and scrubbing repeat until the text stops changing (at most 4 rounds). If it is still changing after the last round, every `<` is escaped and every `](` / `]:` is broken (`]\(`), instead of returning text that no round has checked.
  - A bare `<` at the end of the output is escaped, and truncation neither ends on `<` nor cuts an `&lt;` in half, so two outputs written one after the other cannot form a tag.

  Results:
  - Some of these payloads were already exploitable in 1.7.0; others were added by the first 1.7.1 scrubber and found in review before release.
  - 320,000 attack-weighted random inputs, alone and embedded in a page with later quotes: no script-capable output (jsdom), and the output is stable when sanitized again. Two independent reviews' fuzzers (HTML tokenizer states with a parse5 oracle, Markdown with `commonmark` and `marked` as oracles) found nothing live in several million HTML and Markdown inputs each.
  - 29 Chromium payloads, 15 of which execute against 1.7.0, alone and embedded: none execute.
- **Secret redaction**:
  - A custom `redactedPlaceholder` containing `$&` or `$'` re-inserted the secret it replaced, because it was used as a replacement pattern. It is now inserted literally.
  - `Authorization: Basic <base64>` is redacted, but only with the `Authorization:` header name and only when the value (standard or URL-safe base64) decodes to `user:password`; prose such as `Authorization: Basic auth is required` is kept. It runs after the other detectors, so a token after `Basic` is still redacted whole.
  - The keys `pwd`, `apiKeys`, `accessTokens`, `refreshTokens` and `authTokens` are redacted.

### Fixed
- **Declarative HTML `pattern`s were checked with different flags than the browser.** Browsers compile them with `v` (per code point); `validateArgs` compiled them without flags.
  - Values the form accepts were refused with `VALIDATION_ERROR`, for example `.{1,3}` on two emoji or `[^a]` on one emoji.
  - Patterns that need `v`-only syntax (`[\p{L}--[a-z]]`) were advertised but made every call fail.

  Now:
  - Patterns derived from HTML are compiled and analysed with `u`.
  - Patterns that only work with `v` are no longer advertised, and neither are patterns that `u` and `v` read differently (a class containing `[`, `&&` or `--`, such as `[\w&&\d]`). The browser still checks these on submit.
  - Plain JSON Schema patterns keep the 1.6.0 flag policy.
- **`useAgentAction` `formProps`**:
  - With one checkbox of a group checked, or one option of a `<select multiple>` selected, an array property received a string, so the tool's own schema rejected the submit.
  - Array items were never coerced: `z.array(z.number())` received strings.

  Now:
  - A property that only accepts arrays always gets an array, and each entry is coerced with the `items` schema. This covers `type: "array"`, `["array", "null"]`, a local `$ref` to an array, an `allOf` member that requires an array, `type: "array"` combined with `anyOf`, and `anyOf`/`oneOf` whose non-null branches are arrays, such as `.nullable()`. Each schema node is examined once (cycles and nesting deeper than 4 count as "also accepts a scalar").
  - A property that also accepts a scalar (`["string", "array"]`, `z.union([z.string(), z.array(...)])`) still gets a single value as a scalar, as in 1.7.0.
- **`sanitizeAgentOutput` truncation**:
  - A `maxOutputChars` below 15 returned the 15-character `... [TRUNCATED]` marker, which is longer than the limit.
  - Cuts could split a surrogate pair.

  Both are fixed for `maxOutputChars` and `maxTotalChars`.

### Behaviour changes
- `sanitizeAgentOutput`:
  - `<` / `>` inside an HTML tag (except its opening `<`) are written as `&lt;` / `&gt;`.
  - From a tag that is never closed, later `<` before a letter, `/`, `!` or `?` are escaped: `a <b 'c` becomes `a &lt;b 'c`.
  - Text that only looked like a handler inside an unquoted value is kept. In `<img/src=x/onerror=...>`, `onerror=...` is part of `src` for the browser.
  - A bare `on` attribute is kept (`Record<K, on>`).
  - Object keys containing markup are scrubbed.
  - A `<` at the very end is escaped: `a <` becomes `a &lt;`.
  - A key-like `]:` followed by a real script URL is blocked like a reference definition: `urls[0]: javascript:alert(1)` becomes `urls[0]: #blocked javascript:alert(1)`, also when the URL is on a later line with only blank lines between.
  - The new redacted keys and the `Authorization: Basic` header (see Security).
- Declarative forms and `useAgentAction` arrays: see Fixed.

### Changed
- Dev dependencies: `typescript-eslint` 8.76.0 (supersedes Dependabot PR #4). No runtime dependency changes (there are none).
- Docs: regex modifiers need engine support (Chrome 125+, Node 23+); on Node 22 a `(?i:...)` pattern is invalid and fails every call with `VALIDATION_ERROR`.

## [1.7.0] - 2026-12-23

### Security
- **ReDoS guard rewritten** (`src/core/redos.ts`). The 1.6.0 guard was a heuristic over the pattern text and missed several exponential forms: bounded repeats of an ambiguous group (`^(a+){2,100}b$`, `^(a|a){1,100}$`, `^(a{1,30}){1,10}$`, `^(a{1,2})+$`), sequences of individually small ambiguities (`^(a|a){10}(a|a){10}(a|a){8}$`: 14 s on 29 characters; `a{0,3}` repeated 14 times; `a?` x30 then `a{30}`), wide overlapping alternations (`^x{70}(?:a|a|a|a|a|a|a|a){10}$`: 19 s on 81 characters), quantifiers with zero-padded counts (`{0000000000000000000002,}`), and lookarounds re-run inside a loop (`^(?:(?!.*password.*=).)*$`: 8 s on 7 KB). The guard now parses the pattern, builds a position automaton (bounded repeats unrolled, `(a*)*`-style parallel loops kept) and measures its ambiguity:
  - exponential ambiguity (two different paths from a state back to itself on the same input) is rejected;
  - finite ambiguity is rejected above about 1024 paths: chains of diverge-and-merge points weighted by their number of overlapping branches (`(a|a|a|a|a|a|a|a){10}` counts 8^10), backed by a greedy worst-character simulation over the whole automaton;
  - polynomial backtracking is gated by input length: work O(n^e) from chains of loops, +1 for unanchored patterns whose loops can fail, and, for lookarounds in a loop or after a variable-length part, the lookaround's own cost added to the enclosing part's.
  Backreferences are modelled as an optional copy of the referenced group (still "any text" for a group that is not closed yet), `\p{...}` as any character and `(?i:...)` as case-insensitive for all letters. A pattern whose analysis exceeds 1M counted steps (deterministic; about 10-50 ms) is rejected as "too complex to analyse". Verdicts are cached per pattern (256 entries).
- **CLI (`dom2mcp mcp`) unbounded stdio buffering**: a line without a newline was buffered without limit and rescanned from the start on every chunk (64 MiB: 5.3 s and 670 MB RSS; now 30 ms, then rejected). Messages longer than 16 MiB (UTF-8 bytes) are discarded and answered with `-32600` (`DOM2MCP_MAX_MESSAGE_BYTES` changes the limit).
- **CLI tool metadata**: `tools/list` forwarded page-supplied names, titles, descriptions and schemas unchecked. Tools whose name does not match `^[A-Za-z0-9._-]{1,128}$` are now skipped (with a stderr note). Titles, descriptions, and every string value and property name in `inputSchema` / `outputSchema` (except `pattern`) are cleaned: C0/C1 controls, soft hyphen, U+061C, Hangul fillers, U+180E, zero-width space, LRM/RLM, bidi embeddings/overrides/isolates, invisible operators, BOM, U+FFF9-FFFB, Unicode tag characters and variation selectors 17-256 are removed (ZWJ/ZWNJ and VS1-VS16 are kept; U+2028/2029 become a newline, or a space in titles). Titles are capped at 256 characters, descriptions and schema strings at 4096 (cut on a code-point boundary); tools whose schemas exceed 64 KiB of JSON or 32 levels are skipped.

### Behaviour changes
- **Schema patterns, newly rejected**: the exponential forms above, which 1.6.0 accepted and ran.
- **Schema patterns, refused only for long strings** (`VALIDATION_ERROR`, "schema pattern rejected (ReDoS guard: polynomial backtracking (O(n^e)), so strings longer than N characters are refused)"). Every super-linear pattern now has a length limit, chosen so a run stays around 100 ms on a desktop even if the exponent was underestimated by one:
  - quadratic, O(n^2): 5,000 characters, less for ambiguous patterns (5,000 / sqrt(ambiguity)). For example unanchored `\w+x` or `\d+$`, `^[^\s@]+@[^\s@]+\.[^\s@]+$` (3,535) and `^(a+){2}b$`. 1.6.0 accepted these at any length (`\w+x` on 100,000 characters: 4.9 s).
  - cubic and above: n^(e+1) <= 10^8, so cubic 100 characters, O(n^4) 39, O(n^5) 21. For example `^\S+@\S+\.\S+$`, `^a*a*a*b$`, `^(?:(?!.*password.*=).)*$`.
  Linear patterns, including `^(?:(?!foo).)*$` and `^(?=.*[A-Z])(?=.*\d).{8,}$`, run on any length. To lift a limit, make the repeated parts unable to match the same text (`^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$` is linear) or anchor the pattern with `^`.
- **Schema patterns, now accepted**: unambiguous patterns that the 1.6.0 heuristic rejected, for example Zod's `email` and `rfc5322Email` regexes, slugs (`[a-z0-9]+(-[a-z0-9]+)*`), semver and dotted versions, path and word lists (`\w+(\s\w+)*`), `(a|ab)+` and `(foo|far)+`. Delimited repeats such as `(\d+\.){3}\d+`, full-form IPv6, the WHATWG `type=email` regex, Zod `hostname` / `domain`, BCP 47 tags, `rgb()` groups and `(\w+\s){2}\w+` stay accepted: a repeated body that ends in a delimiter outside its own character set cannot match the same text in several ways. Of 716 regexes from Zod 4.6.7, ajv-formats 3.0.1 and validator 13.15.35, none is newly rejected; one (validator `isSlug`) is limited to 3,535 characters.
- **Pattern flags**: patterns compile without flags, as in 1.6.0, unless they contain `\p{...}`, `\P{...}` or `\u{...}`, or are valid only with `u`; those compile with the `u` flag (JSON Schema semantics: `^\p{L}+$` now matches `é` and no longer matches the literal text `p{L}`; `^\u{2}$` now matches U+0002 instead of `uu`; `^[😀-😎]$`, invalid without `u`, now works). A pattern with `\p{...}` that is invalid with `u` (for example mixed with Annex B syntax such as `[\w-.]`) fails with "invalid schema regex pattern" instead of silently matching the literal text `p{...}`.
- **CLI**: requests whose `id` is an object, array or boolean get `-32600 Invalid Request` (with `id: null`) instead of a response echoing that id. `id: null` is still treated as a notification. `DOM2MCP_MAX_MESSAGE_BYTES` counts UTF-8 bytes. Page tools with invalid names or oversized schemas are no longer listed, and hidden characters are removed from their metadata (see Security).

### Fixed
- `server.json` `description` was 124 characters; the MCP Registry schema (2025-12-11) allows 100, so publishing to the registry would fail. `check-versions` now checks the length and that `name` equals `package.json` `mcpName`.

### Changed
- CI: actions pinned by commit SHA to their current Node 24 majors (`checkout` v7, `setup-node` v7, `configure-pages` v6, `upload-pages-artifact` v5, `deploy-pages` v5; the Node 20 action runtime is gone from GitHub runners), `persist-credentials: false`, per-job permissions, timeouts, `npm ci --ignore-scripts`, `npm audit signatures`, and Node 22/24/26 for the full suite (Node 18/20 keep the smoke test of the built package).
- Release: `.github/workflows/release.yml` publishes with npm trusted publishing (OIDC, provenance, no token; manual dispatch on the tag). `RELEASING.md` documents it and the Node support policy; Dependabot (npm + GitHub Actions, 7-day cooldown) added.
- Demo deployment: the Pages workflow builds in a job with `contents: read` only and no dependency cache; a separate job with `pages: write` / `id-token: write` only deploys.
- Docs: SECURITY.md lists GitHub private vulnerability reporting, what the ReDoS guard does and does not cover (and its own cost: up to about 50 ms and tens of MB the first time a pattern is validated), declarative forms in user-generated HTML, and the CLI limits.
- Dev dependencies: `@types/node` 22.20.8, `@types/react` 19.3.4. No runtime dependency changes (there are none).

## [1.6.0] - 2026-12-22

### Security
- **ReDoS via overlapping alternation in schema `pattern`s**: `validateArgs` only rejected nested quantifiers such as `(a+)+`. A pattern like `^(a|a)*$` with 27 characters of agent input blocked the page's main thread for about 6 seconds. Unbounded-quantified groups (`*`, `+`, `{n,}`) whose alternatives can start with the same character (also when nested inside the quantified group) are now rejected with `VALIDATION_ERROR: schema pattern rejected (unsafe nested quantifier or overlapping alternation)`.

### Behaviour changes
- **Schema patterns now rejected** (from the security fix above), for example `(a|a)*`, `(a|ab)+`, `(\w|\d)*`, `(x|.)+`, `(a?b|b)*`, `(|a)*`, `((a|a)b)*`, `(\f|\s)*`, `(\x61|a)*`. For each alternative the guard computes the set of characters it can start with (literals, escapes such as `\f` `\v` `\t` `\n` `\r` `\0` `\xHH` `\uHHHH` `\cX`, `\d` `\w` `\s` and their negations, `.`, character classes with ranges and negation, and nested groups) and rejects the group only when two sets intersect. An alternative whose first character cannot be determined (empty or optional first atom, lookaround, backreference, `\b`, `\p{...}`, inline modifiers such as `(?i:...)`) counts as overlapping. Disjoint alternatives still pass: `(foo|bar)+`, `([a-z0-9]|-)+`, `([a-z]|[0-9])+`, `(\d|\s)+`, `(\w|\.)+`. Alternatives that share a first character but differ later (`(foo|far)+`) are also rejected. Workaround: make the alternatives start with different characters or use a character class, e.g. `(a|ab)+` → `(ab?)+`, `(\w|\d)+` → `\w+`, `(foo|far)+` → `(f(?:oo|ar))+`.
- **Declarative HTML `pattern` is anchored** in the derived JSON Schema: `pattern="\d{5}"` becomes `^(?:\d{5})$`, which is how browsers apply it (JSON Schema patterns are unanchored). Values the browser would reject now fail with `VALIDATION_ERROR` before the form is touched. Patterns that browsers ignore are no longer exported: invalid under the `v` flag browsers use (e.g. `[a-z-_]`; the `u` flag is only used on engines without `v`), or longer than 256 characters once anchored (the limit `validateArgs` enforces).
- **CLI (`dom2mcp mcp`) request handling**: `ping`, `initialize`, `tools/list` and `resources/*` are answered immediately even while a `tools/call` is pending, so responses can arrive in a different order than requests (JSON-RPC matches them by `id`). `tools/call` requests still run one at a time. `tools/list` is sorted by name.
- **Native WebMCP `execute()` for tools with an `outputSchema`** returns the sanitized value itself instead of `{ content: [{ type: "text", text }] }`. Tools without an `outputSchema` are unchanged.

### Fixed
- **Async Zod refinements always failed** with "Encountered Promise during synchronous parse". `validateArgs` now uses `safeParseAsync` when the schema has it (Zod v3 and v4).
- **WebMCP `outputSchema`**: Chrome 159+ forwards a tool's `outputSchema` to the agent, but `execute()` returned an MCP-style wrapper that never matched it (see Behaviour changes).
- **CLI output-schema contract**: a tool that advertises an object `outputSchema` but returns a non-object produced a result without `structuredContent`, which MCP SDK clients reject ("has an output schema but did not return structured content"). It is now returned as `isError: true` with `[OUTPUT_SCHEMA_MISMATCH]` (and a stderr warning). The message includes the value the tool returned and tells the agent that the tool already ran and must not be retried; the check uses the schemas from the last `tools/list` and only queries the page for a tool that was never listed.
- **`exportTools("mcp")`** emitted non-object `outputSchema`s, which MCP does not allow; they are now omitted (the CLI already did this).
- **CLI blocked on pending tool calls**: requests were processed strictly in order, so a `tools/call` waiting for human approval (up to 60 s) also delayed `ping` and `tools/list`, and clients could time out. `notifications/cancelled` was ignored; it now removes a queued call before it runs, or drops the response of the running call (the page-side call itself cannot be aborted across `page.evaluate`).
- **Declarative submit detection**: `agentInvoked` / `respondWith` were attached by a listener on the form, so an ancestor capture-phase handler that called `stopPropagation()` turned a real, handled submit into `{ submitted: false, reason: "validation_failed" }`, and document/window capture handlers could not call `respondWith`. The listener now sits in the capture phase on the window and on the form's root node, so forms inside a shadow root (where `submit` does not reach the window) work too.
- **Duplicate native registration was silent**: in Chrome, `useAgentAction` (default `declarative: true`) puts `toolname` / `tooldescription` on the form *and* registers the tool imperatively; Chrome registers the form declaratively and rejects the imperative registration, so agents saw the form-derived schema without your annotations. `dom2mcp` now logs one `console.warn` per name when a native `registerTool` fails with `InvalidStateError` and a `<form toolname>` with that name exists.

### Added
- `useAgentAction({ declarative: "auto" })`: omits the declarative form attributes while native `registerTool` is available and keeps them otherwise (SSR and hydration keep them; the tool is registered right after hydration, once the attributes are dropped, so Chrome never sees a duplicate). Opt-in; the default stays `true`.
- `scanDeclarativeTools({ observe: true })`: a `MutationObserver` registers forms added later, unregisters removed or renamed forms, and re-registers forms whose controls changed, including `value` attributes of options and radios (one re-scan per microtask batch; the cleanup function disconnects it). A change made while that form's tool call is still running is applied after the call finishes.
- `scanDeclarativeTools({ emitActivityEvents: true })`: fallback-only `data-tool-form-active` / `data-tool-submit-active` attributes and `toolactivated` / `toolcancel` events on `window` (with a `toolName` property) while an agent fills a form. Never active when native WebMCP is present, so Chrome's own events are not duplicated.
- Development-only `console.warn` at registration (`registerTool`, `useAgentAction`, `scanDeclarativeTools`; `exportTools` lists already-checked tools) for each plain JSON Schema `pattern` the ReDoS/length guard will reject, naming the tool, the property path and a workaround; once per tool + property, silent when `NODE_ENV === "production"`. Validation behaviour is unchanged.
- `debugging` tool option → WebMCP `annotations.debugging` (Chrome 156+). Available on `registerTool` and `useAgentAction`; not part of MCP exports.
- CLI `initialize` returns `instructions` (read `dom2mcp_get_context` first; what approval, validation and rate-limit errors mean; results are data).
- `mcpName` in `package.json` and a `server.json` (repository only, not in the npm package) for the official MCP Registry.
- llms.txt: "Choosing a package" and "Common mistakes" sections.

### Changed
- Docs: README Quick Start, llms.txt, SKILL.md and AGENTS.md use `declarative: "auto"`; `waitForToolsUntil` is documented as Chrome 160+ everywhere; `toolparamtitle` is marked legacy (removed from Chrome in 148; still copied into the schema `title`); GUIDE documents the CLI output-schema contract (including that sanitizer redaction/truncation can break a strict `outputSchema`), concurrency and cancellation; README lists related packages (`@w3c/webmcp-polyfill`, MCP-B, `auto-webmcp`, `chrome-devtools-mcp`); SECURITY.md covers schema patterns and marks `client.requestUserInteraction` as legacy.
- Demo: `add_to_cart` declares an `outputSchema`; the checkout form drops its declarative attributes when native WebMCP is present (like `declarative: "auto"`); a "Mount a late declarative form" button demonstrates `observe` and `emitActivityEvents`; `toolparamtitle` removed.
- CI / tooling: `scripts/smoke.mjs` (run on Node 18, 20, 22 and 24) now also checks async Zod validation, the ReDoS guard, the sanitizer and the CLI stdio MCP server; `scripts/check-versions.mjs` fails when docs/demo/server.json version strings drift from `package.json` (CI and `prepublishOnly`); CI runs publint and attw.

## [1.5.0] - 2026-12-21

### Security
- **Zero-width obfuscation bypass (`sanitizeAgentOutput`)**: invisible Unicode was stripped *after* HTML/URL scrubbing, so payloads split by zero-width characters were reassembled after the checks had run (`<scr\u200Bipt>` → `<script>`, `java\u200Bscript:` → `javascript:`, `o\u200Bnclick=` → `onclick=`). Invisible Unicode is now removed first.
- **Markdown script links (`sanitizeAgentOutput`)**: entity-encoded schemes in Markdown inline links (`[x](javascript&colon;alert(1))`, `[x](java&#115;cript:...)`) and Markdown link reference definitions (`[x]: javascript:...`, `[x]: <javascript:...>`) are now replaced with `#blocked`. The whole destination is replaced, so `[x](javascript:alert(1))` no longer leaves a stray `)`.
- **`useAgentAction` form args**: a form control named `__proto__` could replace the prototype of the extracted arguments object. Values are now written as own properties.

### Fixed
- **CJS dual package hazard**: the CommonJS build of `dom2mcp/react` bundled its own copy of the core, so `require("dom2mcp")` and `require("dom2mcp/react")` had different `AgentBridge` classes and default bridges. CJS output now shares one chunk, like the ESM output.
- **Declarative forms did not submit plain HTML forms**: `scanDeclarativeTools` dispatched a synthetic `submit` event, which never submits a form that has no JavaScript handler, yet reported `submitted: true`. It now calls `form.requestSubmit(submitter)` and sets `agentInvoked` / `respondWith` on the real submit event. When constraint validation blocks the submit, the result is `{ submitted: false, reason: "validation_failed" }`.
- **WebMCP cancellation**: Chrome 153+ calls `execute(input, { signal })`. The signal is now forwarded to `callTool()`, so an agent-side cancel aborts the pending approval (`ABORTED`) and the handler's `ctx.signal`.
- **Vercel AI SDK v5+**: AI SDK rejects raw JSON Schema objects as `inputSchema`. `createVercelAITools(bridge, { jsonSchema })` now wraps each schema with the `jsonSchema` helper you pass from `ai` (kept as an injected function so `dom2mcp` stays dependency-free). Without the option the output is unchanged.
- Tests no longer hardcode the package version; `__DOM2MCP_VERSION__` is injected by Vitest like it is by tsup.

### Added
- `untrustedContentHint` tool option (WebMCP annotation, Chrome 149+) for tools that return user-generated or third-party content, plus `idempotentHint` / `openWorldHint` (MCP annotations). Available on `registerTool`, `useAgentAction`, MCP exports, and the CLI.
- `AgentBridgeOptions.onNativeError(error, { operation, toolName })`: reports native WebMCP failures (for example Chrome rejecting a duplicate tool name or an invalid schema) that were previously swallowed.
- CLI (`dom2mcp mcp`): negotiates MCP `2025-11-25`; advertises object `outputSchema`s and `idempotentHint` / `openWorldHint` in `tools/list`; returns `structuredContent` for plain-object results.
- `dom2mcp/llms-full.txt` package export.
- `npm run smoke` (`scripts/smoke.mjs`): loads the built ESM/CJS entry points through the exports map, runs a bridge call without a DOM, and checks `dom2mcp --version`.

### Changed
- Docs describe the current Chrome WebMCP API (`document.modelContext`, `registerTool(tool, { signal })`, `execute(input, { signal })`) and mark `navigator.modelContext`, `unregisterTool`, `provideContext` / `clearContext`, and `client.requestUserInteraction` as legacy fallbacks. Behaviour for those fallbacks is unchanged.
- README comparison now includes the official `use-webmcp-tool` hook.
- CI: `npm ci`, Node 22/24 for the full suite (Vitest 5 needs Node >= 22.12), smoke test and `npm pack --dry-run`, plus a runtime job that runs the smoke test on Node 18/20. Demo deploy uses Node 22.
- Dev dependencies: Vitest 3 → 5 and patched esbuild (`npm audit`: 0 vulnerabilities). No runtime dependency changes.
- Demo: `read_reviews` uses `untrustedContentHint`, the review payload demonstrates the zero-width and Markdown-entity bypasses being blocked, the wire trace shows `structuredContent`, and the bridge logs `onNativeError`.

## [1.4.2] - 2026-12-21

### Security & Fixes
- **Named HTML5 entity bypass (`src/core/sanitize.ts`):** Decoded `&colon;`, `&Tab;`, and `&NewLine;` (with optional trailing semicolon) in `decodeNumericEntitiesForCheck()` so obfuscated script URLs like `javascript&colon;alert(1)` and `java&Tab;script&colon;alert(1)` are rewritten to `#blocked`.
- **Demo:** Synced demo version references to `v1.4.2`.

## [1.4.1] - 2026-12-21

### Fixes
- **Packaging:** Included `SECURITY.md` in published npm tarball `files`.
- **Demo:** Synced demo version references to `v1.4.1`.

## [1.4.0] - 2026-12-21

### Added
- **Chrome 150+ WebMCP `waitForToolsUntil()` Readiness Lifecycle**: Added `waitUntilReady(promise)` and `whenReady()` on `AgentBridge` (plus `waitForToolsUntil` on `NativeModelContext`), forwarding to `document.modelContext.waitForToolsUntil` / `navigator.modelContext.waitForToolsUntil` when present. Tracks multiple concurrent/chained readiness promises via `Promise.allSettled` so `whenReady()` never hangs or rejects on failed promises. Exposed `whenReady()` on `window.__DOM2MCP__`, added `waitForPageReady(page, timeoutMs?)` on `dom2mcp/playwright`, and awaited readiness in CLI `waitForDom2McpBridge()`.
- **Declarative WebMCP HTML Form Auto-Discovery (`src/core/declarative.ts`)**: Added `scanDeclarativeTools(options?)` (exported from `dom2mcp`) discovering `<form toolname="..." tooldescription="...">` (`[toolparamdescription]`, `[toolparamtitle]`, `toolautosubmit`, `input`/`textarea`/`select`, `min`/`max`/`minlength`/`maxlength`/`pattern`/`required`, single checkboxes, checkbox groups, radio groups, multi-selects, and `<label>` fallbacks). Derives strict JSON Schemas (`additionalProperties: false`), skips already-registered tools by default (`skipExisting: true`), updates React controlled inputs via native prototype value/checked setters + `input`/`change` events, honors `toolautosubmit` (`SubmitEvent` with `agentInvoked`/`respondWith` forwarding when available), and returns an idempotent cleanup function.
- **Vercel AI SDK Tool Adapter**: Added `"vercel-ai"` to `ToolExportFormat`, `exportToolsForProvider()`, and `bridge.exportTools()`, exported `VercelAiExportedTool`, `VercelAiExecutableTool`, and `CreateVercelAIToolsOptions`, and added `createVercelAITools(bridge?, options?)` returning `{ [toolName]: { description, inputSchema, execute } }` routed through `bridge.callTool()` with abort signal forwarding, validation, approval, sanitization, and audit logging.
- **MCP Resources (`resources/list`, `resources/read`)**: Added `listResources()` and `readResource(uri)` on `AgentBridge` and `window.__DOM2MCP__` (plus `listPageResources` and `readPageResource` on `dom2mcp/playwright`), exposing live sanitized page contexts as `dom2mcp://context/<encoded-key>` JSON resources (`mimeType: "application/json"`). Updated `src/cli.ts` stdio MCP server to advertise `capabilities.resources: {}`, implement `resources/list` and `resources/read`, and return JSON-RPC `-32002` for unknown/malformed URIs (`-32602` for missing `uri`).

### Fixed & Security
- **Approval spoofing prevention (`src/core/bridge.ts`)**: When `client.requestUserInteraction()` wraps `requestHumanApproval`, `callTool()` now fails closed unless `requestUserInteraction` both invokes the approval callback AND resolves strictly to `true` (previously only `approved === false` rejected, allowing `undefined` or spoofed truthy values to bypass confirmation).
- **Context sanitization on `window.__DOM2MCP__.getContext()` (`src/core/bridge.ts`)**: The unprivileged global facade now sanitizes context values and descriptions when sanitization is enabled, matching `get_page_context` and MCP Resources while keeping `bridge.getContext()` referentially stable for React.
- **Prototype pollution hardening (`src/core/sanitize.ts`, `src/core/schema.ts`, `src/core/bridge.ts`, `src/core/declarative.ts`)**: Replaced plain bracket writes of dynamic keys with `Object.defineProperty` own-property helpers so `__proto__` keys can never mutate object prototypes.
- **HTML attribute scrubber & URL bypass fixes (`src/core/sanitize.ts`)**: Replaced regex event-handler stripping with a single-pass quote-aware attribute scanner that strips slash-separated handlers (`<img/onerror=...>`, `<svg/onload=...>`) without mangling URLs inside quoted values; decoded numeric HTML entities during script-URL detection (`&#106;avascript:`); blocked `data:image/svg+xml`, `data:application/xhtml+xml`, and angle-bracketed Markdown script links; broadened `URL_BASIC_AUTH_RE` for DB/socket schemes (`postgres://`, `redis://`, `mongodb+srv://`, `mysql://`, `wss://`, `ftp://`) and empty usernames.
- **Schema engine hardening (`src/core/schema.ts`)**: Added cycle guards (`WeakSet`) in `toJsonSchema` and `isOptionalZodField` to prevent stack overflows on recursive `ZodLazy` schemas; added a parenthesis-aware nested unbounded quantifier ReDoS guard (e.g. `^(a+)+$`); fixed `multipleOf` non-finite quotient bypass and non-finite numeric bound validation; fixed `deepEqual` for `Date` and non-plain objects; wrapped `safeParse` and Standard Schema `validate` in `try/catch`.
- **Timer overflow safety (`src/core/bridge.ts`)**: Clamped `approvalTimeoutMs` and `timeoutMs` with `Number.isFinite` and `<= 2_147_483_647` so `Infinity` no longer overflows `setTimeout` and fires immediately.
- **CLI & CDP resilience (`src/cli.ts`)**: Validated stdio JSON-RPC request shape (returning `-32600 Invalid Request`) and guarded the processing chain so malformed frames cannot stall the server; rejected non-object/array `params` and `arguments`; handled WebSocket `close` events and synchronous `ws.send()` throws in `SimpleCdpClient`; validated CDP `webSocketDebuggerUrl` is loopback matching the spawned port; capped startup `stderr` buffering at 64 KB; escalated `SIGTERM` to `SIGKILL` after 3s before profile deletion.
- **React edge cases (`src/react/useAgentContext.ts`, `src/react/AgentXRay.tsx`)**: Serialized `Map` and `Set` in `useAgentContext` so updates trigger re-sync; used `Object.hasOwn(argsByTool, tool.name)` in `<AgentXRay />` so tool names matching `Object.prototype` keys (`toString`, `constructor`) do not render `[native code]`.

## [1.3.0] - 2026-12-13

### Fixed
- **Disabled actions still work for humans**: with `useAgentAction({ enabled: false })`, submitting the form (or calling `invoke`) now runs the handler directly instead of failing with `TOOL_NOT_FOUND`. Agents still cannot see or call the tool.
- **Zod v4 duck-typed arrays** (`toJsonSchema`): array item schemas are now read from `def.element` (v4) or `def.type` only when it is a schema object (v3). Previously v4 arrays produced a wrong `items` schema because `def.type` is the string `"array"`. The same guard now applies to `ZodRecord`, wrappers, and defaults. Added structural support for `int`, `bigint`, `date`, `set`, `catch`, `readonly`, `nonoptional`, `prefault`, `lazy`, `intersection`, v3 `ZodBranded`, string `length`, `multipleOf`, and array `min`/`max`/`length` checks.
- **Schema-less tools**: tools without `inputSchema` are now advertised as `{ type: "object", properties: {}, additionalProperties: true }`, matching the runtime behaviour (any arguments accepted). Previously they were advertised with `additionalProperties: false`.
- **Timeouts now cancel handlers**: tool handlers receive a combined `ctx.signal` that aborts on the caller's signal **or** on `timeoutMs` expiry (previously only the caller's signal, and `undefined` when none was passed).
- **Rate limiting** (`maxCallsPerMinute`) only consumes quota for calls whose arguments pass validation. Calls that then wait for human approval still count, even if rejected or timed out, so agents cannot flood users with approval prompts.
- **Context tool re-registration**: `get_page_context` is restored on the next `setContext()` after a manual `unregisterTool()`. Previously a stale internal flag prevented re-registration.
- **`<AgentGuard />` Escape handling**: Escape only rejects while focus is inside the built-in dialog. With `renderPrompt`, no global key listener is installed and the custom prompt handles its own keys. Previously any Escape key press anywhere on the page rejected the pending approval.
- **`useAgentAction` with `enabled: false`** no longer emits `toolname` / `tooldescription` / `toolautosubmit` / `data-agent-action` in `formProps`.
- **CLI**:
  - The per-command CDP timeout is now 120s (`DOM2MCP_CDP_TIMEOUT_MS`), longer than the default 60s approval timeout. Previously it was a fixed 30s.
  - `window.__DOM2MCP__` discovery now waits 5s by default (previously 1.5s). The wait is configurable with `--wait <ms>` or `DOM2MCP_BRIDGE_TIMEOUT_MS`, and the CLI warns on stderr when the bridge is not found.
  - `SIGINT` / `SIGTERM` / `SIGHUP` close the headless browser and remove the temporary Chrome profile. The profile is removed only after the browser process exits.
  - The CDP fallback now checks for a global `WebSocket` (Node >= 22) before looking for a browser, and its error message names the running Node version.
  - `initialize` replies with the latest supported protocol version (`2025-06-18`) when the client requests an unsupported version, instead of the oldest one.
- **Package exports**: `exports` now uses per-condition types (`import` → `.d.ts`, `require` → `.d.cts`) for `.`, `./react`, and `./playwright`.
- **Docs**: all version references now say 1.2.0 (GUIDE, AGENTS, llms.txt, llms-full.txt, skills, demo esm.sh fallback, SECURITY). `BRIDGE_UNMOUNTED` is now documented in the error-code lists.

### Added
- `createProviderToolNameMap(names)`: maps dom2mcp tool names to names that OpenAI and Anthropic accept.
- `useAgentAction({ declarative: false })`: omits the declarative WebMCP form attributes, so the browser does not also register the `<form>` as a tool under the same name.
- The JSON Schema validator now enforces `minItems`, `maxItems`, `uniqueItems`, and `multipleOf`.

### Security
- **Sanitizer** (`stripHtmlTags`) now also removes `<iframe>`, `<frame>`, `<frameset>`, `<object>`, `<embed>`, `<applet>`, `<link>`, `<meta>`, and `<base>`. It also removes inline `on*=` event-handler attributes and neutralizes `javascript:`, `vbscript:`, and `data:text/html` URLs in attributes and Markdown links. Tag stripping repeats until the output stops changing, so nested or split tags cannot reassemble. This is still best-effort, not a full HTML sanitizer, and the README now says so.
- **Key redaction** now covers `auth`, `jwt`, `bearer`, `passwd`, `privateKey`, `accessKey`, `signingKey`, `encryptionKey`, `sessionId`, `sessionToken`, `sessionKey`, `sid`, `csrf`, `xsrf`, `cvv`, and `cvc`. Matching is word-based, so `author`, `authority`, and `side` are not redacted.
- Docs now state that `<AgentGuard />` is not a security boundary against agents that can drive the DOM.

### Changed (behaviour)
- **OpenAI / Anthropic exports** rewrite tool names that don't match `^[a-zA-Z0-9_-]{1,64}$`. For example, `cart.add` becomes `cart_add`. A deterministic 8-character hash suffix is added on collisions or truncation. MCP exports keep the original names.
- `UseAgentActionFormProps` attributes are now optional (`Partial<FormToolAttributes>`).
- Values under keys such as `auth`, `jwt`, or `sessionId` are now redacted.
- CI now runs the build before the tests, so the built-CLI test (`40b`) runs in CI instead of being silently skipped.

## [1.2.0] - 2026-12-07

### Added
- **Multi-Provider Tool Schema Export (`src/core/export.ts`)**: Added `exportToolsForProvider(tools, format)` and `bridge.exportTools(format)` supporting `'mcp'`, `'openai'`, and `'anthropic'` formats along with `ToolExportFormat`, `McpExportedTool`, `OpenAiExportedTool`, and `AnthropicExportedTool` types.
- **Batch Tool Execution (`bridge.callToolsBatch`)**: Added `AgentBatchCallItem`, `AgentBatchOptions`, and `bridge.callToolsBatch(calls, options?)` supporting sequential (`stopOnError`) and `parallel: true` execution with every call routed through `callTool()` validation, HITL approval, sanitization, and audit logging.
- **Structured Audit Log Filtering (`AuditLogFilter`)**: Updated `bridge.getAuditLog(filter?)` to filter by `toolName`, `status`, `source`, `since`, and `limit` while returning `this.snapshot.auditLog` unchanged when `filter` is omitted to preserve referential stability.

### Security
- **Expanded Secret Redaction (`sanitizeAgentOutput`)**: Added value-level redaction in `redactStringSecrets` for Stripe keys (`sk_live_...`, `sk_test_...`, `rk_live_...`, `rk_test_...`), Slack tokens (`xoxb-...`, `xoxp-...`, `xoxa-...`, `xoxr-...`, `xoxs-...`), Google API keys (`AIza...`), and URL basic-auth credentials (`https://user:pass@host` -> `https://[REDACTED]@host` preserving protocol and host).

## [1.1.0] - 2026-12-05

### Added
- **Zero-Dependency Local Stdio MCP CLI Bridge (`npx dom2mcp`)**:
  - Added `src/cli.ts` compiled to `dist/cli.cjs` (`#!/usr/bin/env node`) and registered `"bin": { "dom2mcp": "dist/cli.cjs" }`.
  - Added `dom2mcp mcp <url>` starting a zero-dependency stdio JSON-RPC 2.0 MCP server (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) that connects lazily via Playwright or local Chrome/Edge CDP (`fetch` + native Node `WebSocket`), exposes every `window.__DOM2MCP__` tool at top level plus built-in `dom2mcp_get_context`, and forwards `tools/call` into `callPageTool(page, name, args, { source: "mcp-cli" })`.
  - Added `dom2mcp list <url> [--json]`, `dom2mcp call <url> <toolName> [argsJson]`, `-v`/`--version`, `-h`/`--help`, and symlink-safe `isDirectExecution()` via `fs.realpathSync`.
  - Exported pure testable CLI/MCP server primitives (`runCli`, `handleMcpMessage`, `createDom2McpServer`, `parseCliArgs`) and added `"mcp-cli"` to `AgentCallSource`.
- **Interactive Demo MCP Bridge & Wire Trace (`demo/index.html`)**: Added a **Local MCP Bridge (`npx dom2mcp mcp`)** integration card (`claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000`) and a **Live MCP JSON-RPC 2.0 Wire Trace** panel updating in real time as simulated agent actions execute.

## [1.0.0] - 2026-12-05

### Added
- **Documentation & Live Playground**: Added comprehensive [`docs/GUIDE.md`](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md), slimmed `README.md`, and upgraded `demo/index.html` to a live `<script type="module">` wired directly to the real `dom2mcp` runtime (`createAgentBridge`, `sanitizeAgentOutput`, `detectWebMcpSupport`) with `https://esm.sh/dom2mcp@1.0.0` + inline fallback and `padding-bottom: 120px` clearance for `<AgentXRay />`.
- **Dynamic Build Version (`tsup.config.ts`)**: Reads version directly from `package.json` (`1.0.0`) with matching `homepage` (`https://ytahirkose.github.io/dom2mcp/`).

### Fixed
- **Critical Playground Script Termination Bug (`demo/index.html`)**: Escaped literal `</script>` inside the untrusted mock review payload (`\x3Cscript>...\x3C/script>`) so HTML parsing never terminates `<script type="module">` early, restoring all 5 simulated agent buttons, `<AgentGuard />` interception, sanitizer demo, bypass proof, and `<AgentXRay />` audit log.

## [0.2.0] - 2026-12-05

### Security
- **Privilege Isolation on `window.__DOM2MCP__`**: Removed `approve`, `reject`, `getPendingApprovals`, `getAuditLog`, and raw `bridge` from the default `window.__DOM2MCP__` global facade. `window.__DOM2MCP__` now exposes only `{ version, listTools, callTool, getContext, detectWebMcpSupport }` unless `unsafeExposeDevtools: true` is explicitly opted in.
- **Value-Level Secret Redaction & Error Sanitization**: `sanitizeAgentOutput` now redacts leaked JWT (`eyJ...`), `Bearer ...`, `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, and `-----BEGIN ... PRIVATE KEY-----` values, strips HTML comments (`<!--...-->`), `<noscript>`, and `<template>` blocks, avoids false positives on words like `"secretary"` and `"tokenizer"` via tokenized word matching, enforces `maxDepth`, `maxArrayLength`, and `maxTotalChars` budgets, and sanitizes thrown `err.message` strings before returning errors or writing audit logs.
- **ReDoS & Schema Enforcement**: Capped `schema.pattern` regex length at 256 characters and fixed `additionalProperties: false` enforcement when `properties` is omitted.
- **Consumer-Focused `AGENTS.md`**: Removed local machine path and maintainer-only build notes from `AGENTS.md`.

### Added
- **Playwright Entrypoint (`dom2mcp/playwright`)**: Exported `getPageTools(page)`, `callPageTool(page, name, args, options?)`, `getPageContext(page)`, and `detectPageWebMcpSupport(page)`.
- **Strict React JSX Augmentations (`src/react/jsx.d.ts`)**: Augmented `FormHTMLAttributes` (`toolname`, `tooldescription`, `toolautosubmit`) and `InputHTMLAttributes` / `SelectHTMLAttributes` / `TextareaHTMLAttributes` (`toolparamdescription`, `toolparamtitle`) via `dom2mcp/react`.
- **shadcn/ui Registry Block & Interactive Demo**: Added `registry/agent-guard.json` (shadcn v4 custom registry block) and standalone `demo/index.html` storefront + browser AI agent playground.
- **LLM Documentation**: Expanded `llms.txt` and added `llms-full.txt`, plus package exports for `./playwright`, `./llms.txt`, and `./package.json`.

### Changed
- **Chrome WebMCP 2026 Alignment**: Checks `document.modelContext` first before falling back to `navigator.modelContext` (adding `namespace` to `WebMcpSupportInfo`), adds `AbortController` `signal` unregistration, wraps native async calls safely, supports `provideContext({ tools })` / `clearContext()` fallback, passes `client?.requestUserInteraction?.(...)` around `requestHumanApproval`, validates tool names against `/^[a-zA-Z0-9._-]{1,128}$/`, and supports `title`, `outputSchema`, `destructiveHint`, and `consequentialHint`.
- **React 18/19 `<StrictMode>` & Compiler Compliance**: Added `AgentBridge.mount()` / `unmount()` for `<AgentProvider>` remount survival and multi-provider `window.__DOM2MCP__` ownership safety; moved ref mutations out of render in `useAgentAction` and `useAgentContext`; added `formProps.onSubmit` (`preventDefault()`, `FormData`, `toolautosubmit`, and WebMCP `event.agentInvoked` / `event.respondWith`); updated `isRunning` / `lastResult` / `lastError` reactively on external WebMCP/`window.__DOM2MCP__` invocations; used granular `useSyncExternalStore` selector for `webMcpSupported`; serialized dynamic schemas in `useEffect` deps.
- **Universal Schema Engine**: Checks Standard JSON Schema v1 (`~standard.jsonSchema.input`) and `.toJSONSchema()` first; adds Zod conversion for `ZodUnion`/`ZodDiscriminatedUnion`, `ZodRecord`, `ZodTuple` (`prefixItems`), `ZodEffects`/`ZodPipe`/`ZodTransform`, `ZodNativeEnum`, Zod v4 `catchall: never`, and exclusive bounds (`exclusiveMinimum`/`exclusiveMaximum`).
- **Accessible Portal UI & Target Pulse**: Portaled `<AgentGuard />` and `<AgentXRay />` to `document.body` (SSR-safe), added `useId()` + focus capture/Tab focus trap/focus restore to `<AgentGuard />`, and added `[data-agent-action="<name>"]` visual highlight pulse to `<AgentXRay />`.

## [0.1.0] - 2026-12-04

### Added
- Initial release of `dom2mcp` core bridge, schema adapter, output sanitizer, HITL gate, audit log, and React bindings.
