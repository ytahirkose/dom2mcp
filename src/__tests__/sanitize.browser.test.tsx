import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactAndScrub, sanitizeArgsForPrompt } from "../core/sanitize";
import { createAgentBridge, sanitizeAgentOutput } from "../index";

describe("sanitizer bypasses", () => {
  function clearModelContext(): void {
    for (const host of [document, navigator]) {
      delete (host as unknown as Record<string, unknown>).modelContext;
    }
  }
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  it("strips invisible Unicode before HTML scrubbing so zero-width splits cannot reassemble payloads", () => {
    const out = sanitizeAgentOutput(
      '<a href="java\u200Bscript:alert(1)">x</a> <scr\u200Bipt>alert(1)</scr\u200Bipt> <img o\u200Bnerror="x" src="a.png"> [y](java\u200Bscript:alert(2))'
    ) as string;
    expect(out).not.toMatch(/javascript:/i);
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/onerror/i);
    expect(out).toContain('href="#blocked"');
    expect(out).toContain("[y](#blocked)");
  });

  it("blocks entity-encoded script schemes in Markdown inline links and reference definitions", () => {
    expect(sanitizeAgentOutput("[x](javascript&colon;alert(1))")).toBe("[x](#blocked)");
    expect(sanitizeAgentOutput("[x](java&#115;cript:alert(1))")).toBe("[x](#blocked)");
    expect(sanitizeAgentOutput("[ref]: javascript:alert(1)")).toBe("[ref]: #blocked");
    expect(sanitizeAgentOutput("[ref]: <javascript:alert(1)>")).toBe("[ref]: #blocked");
    expect(sanitizeAgentOutput("  [ref]:\n  vbscript:msgbox(1)")).toBe("  [ref]:\n  #blocked");
  });

  it("replaces the whole Markdown destination (balanced parentheses) without leaving a stray ')'", () => {
    expect(sanitizeAgentOutput("[x](javascript:alert(1))")).toBe("[x](#blocked)");
    expect(sanitizeAgentOutput('![i](javascript:alert(1) "t")')).toBe('![i](#blocked "t")');
  });

  it("leaves safe Markdown links untouched", () => {
    const safe =
      "see [docs](https://example.com/a_(b)) and [ok]: https://x.y and ![img](data:image/png;base64,AAA)";
    expect(sanitizeAgentOutput(safe)).toBe(safe);
  });
});

describe("redaction, limits and markup", () => {
  function clearMockModelContext(): void {
    for (const host of [document, navigator]) {
      try {
        delete (host as unknown as Record<string, unknown>).modelContext;
      } catch {
        Object.defineProperty(host, "modelContext", {
          configurable: true,
          writable: true,
          value: undefined
        });
      }
    }
  }
  beforeEach(() => {
    clearMockModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearMockModelContext();
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sanitizeAgentOutput redacts sensitive keys on word tokens without false positives on 'secretary' or 'tokenizer'", () => {
    const result = sanitizeAgentOutput(
      {
        username: "ada",
        maxTokens: 4096,
        secretary: "Maya Lin",
        tokenizer: "cl100k_base",
        author: "Grace Hopper",
        password: "p1",
        accessToken: "tok_123",
        clientSecret: "sec_456",
        authorization: "Bearer xyz123456",
        cookie: "sid=abc",
        apiKey: "key_789",
        user_api_key: "key_nested",
        creditCard: "4111-xxxx",
        ssn: "123-45-6789",
        nested: {
          privatePin: "9999"
        }
      },
      { redactKeys: ["privatePin"] }
    ) as Record<string, unknown>;

    expect(result.username).toBe("ada");
    expect(result.maxTokens).toBe(4096);
    expect(result.secretary).toBe("Maya Lin");
    expect(result.tokenizer).toBe("cl100k_base");
    expect(result.author).toBe("Grace Hopper");
    expect(result.password).toBe("[REDACTED]");
    expect(result.accessToken).toBe("[REDACTED]");
    expect(result.clientSecret).toBe("[REDACTED]");
    expect(result.authorization).toBe("[REDACTED]");
    expect(result.cookie).toBe("[REDACTED]");
    expect(result.apiKey).toBe("[REDACTED]");
    expect(result.user_api_key).toBe("[REDACTED]");
    expect(result.creditCard).toBe("[REDACTED]");
    expect(result.ssn).toBe("[REDACTED]");
    expect((result.nested as Record<string, unknown>).privatePin).toBe("[REDACTED]");
  });

  it("sanitizeAgentOutput strips comments, scripts/styles/noscript/template, invisible Unicode, truncates strings, and breaks circular refs", () => {
    const shared = { tag: "ok" };
    const circular: Record<string, unknown> = {
      a: shared,
      b: shared,
      payload:
        "Hello<!-- prompt injection --><script>alert(1)</script><style>body{}</style><noscript>hide</noscript><template>tpl</template>\u200B\u202E\u{E0001}World",
      longText: "A".repeat(80)
    };
    circular.self = circular;

    const clean = sanitizeAgentOutput(circular, { maxOutputChars: 30 }) as Record<string, unknown>;

    expect(clean.a).toEqual({ tag: "ok" });
    expect(clean.b).toEqual({ tag: "ok" });
    expect(clean.self).toBe("[Circular]");
    expect(clean.payload).toBe("HelloWorld");
    expect(String(clean.longText)).toHaveLength(30);
    expect(String(clean.longText)).toMatch(/\.\.\. \[TRUNCATED\]$/);
  });

  it("redacts value-level secrets (JWT, Bearer, sk-, ghp_, github_pat_, AKIA, PEM private keys)", () => {
    const payload = {
      signedPayload: "Token is eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123sig",
      headerLine: "Header: Bearer super_secret_token_999",
      openai: "Key: sk-proj-abcdef1234567890",
      githubClassic: "ghp_1234567890abcdefghij",
      githubPat: "github_pat_11ABCDEFG_0123456789abcdef",
      aws: "AKIAIOSFODNN7EXAMPLE",
      pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"
    };

    const clean = sanitizeAgentOutput(payload) as Record<string, string>;
    expect(clean.signedPayload).toBe("Token is [REDACTED]");
    expect(clean.headerLine).toBe("Header: [REDACTED]");
    expect(clean.openai).toBe("Key: [REDACTED]");
    expect(clean.githubClassic).toBe("[REDACTED]");
    expect(clean.githubPat).toBe("[REDACTED]");
    expect(clean.aws).toBe("[REDACTED]");
    expect(clean.pem).toBe("[REDACTED]");
  });

  it("enforces maxDepth, maxArrayLength, and maxTotalChars payload budgets across the whole tree", () => {
    const deep = { a: { b: { c: { d: "too-deep" } } } };
    expect(sanitizeAgentOutput(deep, { maxDepth: 2 })).toEqual({
      a: { b: "[MaxDepth]" }
    });

    const longArray = [1, 2, 3, 4, 5, 6];
    expect(sanitizeAgentOutput(longArray, { maxArrayLength: 3 })).toEqual([1, 2, 3]);

    const hugeTree: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      hugeTree[`item_${i}`] = "X".repeat(20);
    }
    const capped = sanitizeAgentOutput(hugeTree, { maxTotalChars: 140 });
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(140);
  });

  it("sanitizeAgentOutput redacts deeply nested JWT/Bearer/AWS secrets and survives circular structures while preserving benign fields", async () => {
    const sharedSafe = { label: "safe-leaf", count: 7 };
    const cyclicArray: unknown[] = ["AKIAIOSFODNN7EXAMPLE"];
    cyclicArray.push(cyclicArray);

    const root: Record<string, unknown> = {
      benign: {
        status: "healthy",
        retries: 3,
        active: true,
        secretary: "Ada Lovelace",
        tokenizer: "cl100k_base"
      },
      sharedOne: sharedSafe,
      sharedTwo: sharedSafe,
      deep: {
        level1: {
          items: [
            {
              note: "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzQifQ.sig987654",
              header: "Authorization: Bearer tok_live_secret_987654",
              cloud: "aws_id=AKIA1234567890ABCDEF",
              safeText: "orders processed"
            }
          ],
          metaMap: new Map<string, unknown>([
            ["sessionJwt", "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJkb20ybWNwIn0.abc123"],
            ["region", "eu-central-1"]
          ]),
          cyclicArray
        }
      }
    };
    const childCycle: Record<string, unknown> = { tag: "child" };
    childCycle.parent = root;
    root.child = childCycle;
    root.self = root;

    const sanitized = sanitizeAgentOutput(root) as {
      benign: Record<string, unknown>;
      sharedOne: { label: string; count: number };
      sharedTwo: { label: string; count: number };
      deep: {
        level1: {
          items: Array<Record<string, string>>;
          metaMap: Record<string, string>;
          cyclicArray: unknown[];
        };
      };
      child: { tag: string; parent: string };
      self: string;
    };

    expect(sanitized.benign).toEqual({
      status: "healthy",
      retries: 3,
      active: true,
      secretary: "Ada Lovelace",
      tokenizer: "cl100k_base"
    });
    // Non-circular shared sibling objects are preserved (not misclassified as [Circular])
    expect(sanitized.sharedOne).toEqual({ label: "safe-leaf", count: 7 });
    expect(sanitized.sharedTwo).toEqual({ label: "safe-leaf", count: 7 });
    // Deeply nested JWT, Bearer, and AWS AKIA secrets are redacted while benign fields remain
    expect(sanitized.deep.level1.items[0]).toEqual({
      note: "jwt=[REDACTED]",
      header: "Authorization: [REDACTED]",
      cloud: "aws_id=[REDACTED]",
      safeText: "orders processed"
    });
    expect(sanitized.deep.level1.metaMap).toEqual({
      sessionJwt: "[REDACTED]",
      region: "eu-central-1"
    });
    expect(sanitized.deep.level1.cyclicArray).toEqual(["[REDACTED]", "[Circular]"]);
    expect(sanitized.child).toEqual({ tag: "child", parent: "[Circular]" });
    expect(sanitized.self).toBe("[Circular]");

    // Verify tool call output sanitization through AgentBridge applies the same protections
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "fetch_debug_bundle",
      description: "Return nested diagnostic bundle",
      handler: () => root
    });
    const callRes = await bridge.callTool("fetch_debug_bundle", {});
    expect(callRes.ok).toBe(true);
    const data = callRes.data as typeof sanitized;
    expect(data.benign.status).toBe("healthy");
    expect(data.deep.level1.items[0]?.note).toBe("jwt=[REDACTED]");
    expect(data.deep.level1.items[0]?.header).toBe("Authorization: [REDACTED]");
    expect(data.deep.level1.items[0]?.cloud).toBe("aws_id=[REDACTED]");
    expect(data.self).toBe("[Circular]");
    bridge.destroy();
  });

  it("sanitizeAgentOutput redacts Stripe keys, Slack tokens, Google API keys, and URL basic-auth credentials while preserving protocol & host", () => {
    const stripeLiveKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUv"].join("_");
    const stripeRestrictedKey = ["rk", "test", "99ZzYyXxWwVvUuTtSsRrQq"].join("_");
    const slackBotToken = ["xoxb", "1234567890", "1234567890", "abcdef1234"].join("-");
    const slackUserToken = ["xoxp", "9988776655", "1122334455", "xyz9876543"].join("-");
    const googleMapsKey = "AIza" + "SyDaB1CdEfGhIjKlMnOpQrStUvWxYz12345";
    const payload = {
      stripeLive: `charge failed with ${stripeLiveKey}`,
      stripeRestricted: `key=${stripeRestrictedKey}`,
      slackBot: `token=${slackBotToken}`,
      slackUser: slackUserToken,
      googleApi: `mapsKey=${googleMapsKey}`,
      webhook: "POST https://admin:s3cr3tPass!@hooks.example.com:8443/ingest?ok=1",
      httpUrl: "http://alice:hunter2@internal.local/status",
      cleanUrl: "https://public.example.com/v1/items"
    };

    const sanitized = sanitizeAgentOutput(payload) as typeof payload;
    expect(sanitized.stripeLive).toBe("charge failed with [REDACTED]");
    expect(sanitized.stripeRestricted).toBe("key=[REDACTED]");
    expect(sanitized.slackBot).toBe("token=[REDACTED]");
    expect(sanitized.slackUser).toBe("[REDACTED]");
    expect(sanitized.googleApi).toBe("mapsKey=[REDACTED]");
    expect(sanitized.webhook).toBe("POST https://[REDACTED]@hooks.example.com:8443/ingest?ok=1");
    expect(sanitized.httpUrl).toBe("http://[REDACTED]@internal.local/status");
    expect(sanitized.cleanUrl).toBe("https://public.example.com/v1/items");
  });
});

describe("regressions", () => {
  function clearMockModelContext(): void {
    for (const host of [document, navigator]) {
      try {
        delete (host as unknown as Record<string, unknown>).modelContext;
      } catch {
        Object.defineProperty(host, "modelContext", {
          configurable: true,
          writable: true,
          value: undefined
        });
      }
    }
  }
  beforeEach(() => {
    clearMockModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearMockModelContext();
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sanitizer strips iframe/object/embed/link/meta, on* handlers, javascript: URLs, and redacts extended secret keys", () => {
    const html =
      '<img src=x onerror="alert(1)" alt="a">hi<iframe src="https://e.com">x</iframe>' +
      '<a href=" javascript:alert(1)" onclick=\'x\'>l</a><meta http-equiv="refresh" content="0">' +
      '<link rel=stylesheet href=x><embed src=x><object data="x">o</object> [c](javascript:void)';
    const out = sanitizeAgentOutput(html) as string;
    expect(out).not.toMatch(/iframe|<object|<embed|<link|<meta|onerror|onclick|javascript:/i);
    expect(out).toContain('<img src=x alt="a">');
    expect(out).toContain("hi");

    const prose = 'Plain javascript: tutorial, a < b > c, <b class="x">bold</b>';
    expect(sanitizeAgentOutput(prose)).toBe(prose);

    const keys = sanitizeAgentOutput({
      author: "Ada",
      authority: "x",
      authorId: 1,
      auth: "a",
      authHeader: "b",
      privateKey: "c",
      accessKeyId: "d",
      sessionId: "e",
      jwt: "f",
      refreshToken: "g",
      clientSecret: "h",
      side: "left"
    }) as Record<string, unknown>;
    expect(keys).toMatchObject({ author: "Ada", authority: "x", authorId: 1, side: "left" });
    for (const k of [
      "auth",
      "authHeader",
      "privateKey",
      "accessKeyId",
      "sessionId",
      "jwt",
      "refreshToken",
      "clientSecret"
    ]) {
      expect(keys[k]).toBe("[REDACTED]");
    }
  });

  it("sanitizer blocks prototype pollution, slash-separated event handlers, encoded script URLs, and DB URL creds", () => {
    const pollutedInput = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as unknown;
    const sanitizedObj = sanitizeAgentOutput(pollutedInput) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(sanitizedObj)).toBe(Object.prototype);
    expect(sanitizedObj.safe).toBe("ok");

    const htmlPayload =
      '<svg/onload=alert(1)><img/onerror="alert(2)" src=x>' +
      '<a href="https://example.com/onclick=1">keep</a>' +
      '<a href="&#106;avascript:alert(1)">enc</a>' +
      '<a href="javascript&colon;alert(1)">colon</a>' +
      '<a href="java&Tab;script&colon;alert(1)">tab</a>' +
      '<a href="data:image/svg+xml,<svg/>">svg</a>' +
      " [bad](<javascript:alert(1)>)";
    const cleaned = sanitizeAgentOutput(htmlPayload) as string;
    expect(cleaned).not.toMatch(
      /onload|onerror|&#106;avascript:|&colon;|&Tab;|data:image\/svg\+xml|javascript:/i
    );
    expect(cleaned).toContain('<a href="https://example.com/onclick=1">keep</a>');
    expect(cleaned).toContain('href="#blocked"');
    expect(cleaned).toContain("](#blocked)");

    const creds = sanitizeAgentOutput({
      pg: "postgres://admin:s3cr3t@db.internal:5432/app",
      redis: "redis://:redispass@cache.local:6379/0"
    }) as Record<string, string>;
    expect(creds.pg).toBe("postgres://[REDACTED]@db.internal:5432/app");
    expect(creds.redis).toBe("redis://[REDACTED]@cache.local:6379/0");
  });
});

describe("block-quote markers inside HTML tags", () => {
  // What a Markdown renderer hands to the HTML parser: block-quote markers removed.
  const unquote = (md: string): string =>
    md.replace(/(^|\r\n|\r|\n)[ \t]*(?:-[ \t]+)?(?:>[ \t]?)+/g, "$1");
  const live = (html: string): string[] => {
    const doc = new DOMParser().parseFromString(`<body>${html}`, "text/html");
    return Array.from(doc.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes)
        .filter((a) => /^on/i.test(a.name) || /^\s*javascript:/i.test(a.value))
        .map((a) => `${el.localName}.${a.name}`)
    );
  };

  for (const nl of ["\n", "\r\n", "\r"]) {
    for (const payload of [
      `> <img src=x${nl}> onerror=alert(1) >`,
      `> <img src=x ${nl} >> onerror=alert(1) >`,
      `> <a${nl}> href=javascript:alert(1)>x</a>`,
      `> <a href=${nl}> "javascript:alert(1)">x</a>`,
      `> <a href="x"${nl}${nl}> onclick=alert(1)>x</a>`,
      `- > <img src=x${nl}  > onerror=alert(1) >`
    ]) {
      it(JSON.stringify(payload), () => {
        const out = sanitizeAgentOutput(payload) as string;
        expect(live(unquote(out)), out).toEqual([]);
        expect(live(out), out).toEqual([]);
        expect(sanitizeAgentOutput(out)).toBe(out);
      });
    }
  }

  it("keeps ordinary multi-line tags and text", () => {
    expect(sanitizeAgentOutput('<a\n  href="/x"\n  title="y"\n>link</a>')).toBe(
      '<a\n  href="/x"\n  title="y">link</a>'
    );
    expect(sanitizeAgentOutput("<br /\n>")).toBe("<br />");
    expect(sanitizeAgentOutput('<a href="/x" >link</a>\n> quote')).toBe(
      '<a href="/x" >link</a>\n> quote'
    );
  });

  it("stays linear", () => {
    const started = performance.now();
    sanitizeAgentOutput(`<a${"\n".repeat(200_000)}x>`.repeat(2), { maxOutputChars: 0 });
    sanitizeAgentOutput("<a\n>".repeat(50_000), { maxOutputChars: 0 });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("HTML scrubbing", () => {
  // Script-capable output after the browser's HTML parser has read it (jsdom):
  // dangerous elements, event-handler attributes, script URLs in URL attributes.
  const DANGEROUS_ELEMENTS = new Set(
    "script,iframe,frame,frameset,object,embed,applet,link,meta,base,style".split(",")
  );
  const URL_ATTRIBUTE =
    /^(?:.*:)?(href|src|action|formaction|data|to|from|by|values|poster|background)$/i;
  function liveIssues(html: string): string[] {
    const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}`, "text/html");
    const found: string[] = [];
    const walk = (root: ParentNode): void => {
      for (const el of Array.from(root.querySelectorAll("*"))) {
        const name = el.localName.toLowerCase();
        if (DANGEROUS_ELEMENTS.has(name) && el.closest("body")) found.push(`<${name}>`);
        for (const attr of Array.from(el.attributes)) {
          if (/^on[a-z]+$/i.test(attr.name)) found.push(`${name}@${attr.name}`);
          else if (URL_ATTRIBUTE.test(attr.name)) {
            const parts =
              attr.name.toLowerCase() === "values" ? attr.value.split(";") : [attr.value];
            for (const part of parts) {
              const url = part.replace(/^[\u0000-\u0020]+/, "").replace(/[\t\n\r]/g, "");
              if (/^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml)/i.test(url)) {
                found.push(`${name}@${attr.name}=script-url`);
              }
            }
          }
        }
        if (el instanceof HTMLTemplateElement) walk(el.content);
      }
    };
    walk(doc);
    return found;
  }
  /** Live on its own, and when embedded in a page that has quotes later on. */
  function liveAnywhere(output: string): string[] {
    return [
      ...liveIssues(output),
      ...liveIssues(`<div>${output}</div><p class="a" title='b'>x</p>`)
    ];
  }
  const X = "<img src=x onerror=alert(1)>";

  it("an unterminated tag does not switch scrubbing off for the rest (title, end tag, comment, CDATA, raw text)", () => {
    for (const payload of [
      `<title><b x='</title>${X}`,
      `</p title="<b x='">${X}`,
      `<!--<b x='--!>${X}`,
      `<svg><![CDATA[<b x=']]>${X}`,
      `<?<b x='>${X}`,
      `<textarea><b x='</textarea>${X}`,
      `<xmp><b x='</xmp>${X}`,
      // Unterminated at the end: inert alone, live once embedded before a quote.
      "<img src=x onerror=alert(1) "
    ]) {
      const out = sanitizeAgentOutput(payload) as string;
      expect(liveAnywhere(out), `${payload} -> ${out}`).toEqual([]);
    }
    // Ordinary text with a stray `<` and quote is only escaped from that point.
    expect(sanitizeAgentOutput("a <b 'c")).toBe("a &lt;b 'c");
  });

  it("removing an attribute never joins its neighbours", () => {
    for (const payload of [
      '<img o onx=""nerror=alert(1) src=x>',
      '<a hr onx=""ef=javascript:alert(1)>x</a>',
      '<ifr onx=""ame srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;">',
      '<scr onx=""ipt src=//e></script>'
    ]) {
      const out = sanitizeAgentOutput(payload) as string;
      expect(liveAnywhere(out), `${payload} -> ${out}`).toEqual([]);
      expect(out).not.toMatch(/<(?:script|iframe)\b|onerror|href=javascript/i);
    }
    expect(sanitizeAgentOutput('<img o onx=""nerror=1>')).toBe("<img o nerror=1>");
  });

  it("scrubbing is the last step: Markdown, redaction, placeholders and truncation cannot reopen a tag", () => {
    for (const payload of [
      "<img x=](<javascript:> src=x onerror=alert(1) y=z>",
      "<img src=x title='-----BEGIN PRIVATE KEY-----'><b title=\"-----END PRIVATE KEY----- ' onerror=alert(1) x=y\">z",
      '<a title="https://a:"id=\'@"onmouseover=alert(1) x="y"\'>',
      "sk-abcdefghijklmnop(javascript:alert(1))"
    ]) {
      const out = sanitizeAgentOutput(payload) as string;
      expect(liveAnywhere(out), `${payload} -> ${out}`).toEqual([]);
    }
    // `[REDACTED]` + `(javascript:...)` must not become a Markdown script link.
    expect(sanitizeAgentOutput("sk-abcdefghijklmnop(javascript:alert(1))")).toBe(
      "[REDACTED](#blocked)"
    );

    // A custom placeholder with markup, in values and for sensitive keys.
    const evil = { redactedPlaceholder: "<img src=x onerror=alert(1)>" };
    const out = sanitizeAgentOutput(
      { password: "x", note: "key sk-abcdefghijklmnop", re: /<img src=x onerror=alert(1)>/ },
      evil
    ) as Record<string, string>;
    for (const value of Object.values(out)) expect(liveAnywhere(String(value)), value).toEqual([]);
    // Keys are page data too.
    const keyed = sanitizeAgentOutput({ "<img src=x onerror=alert(1)>": 1 }) as Record<
      string,
      unknown
    >;
    for (const key of Object.keys(keyed)) expect(liveAnywhere(key), key).toEqual([]);

    // Truncation never leaves half a tag, at any length.
    const text = "intro <a href=/x title='a b c'>link</a> and <img src=x alt=\"y z\"> end";
    for (let limit = 1; limit <= text.length + 20; limit += 1) {
      const cut = sanitizeAgentOutput(text, { maxOutputChars: limit }) as string;
      expect(cut.length, `limit ${limit}`).toBeLessThanOrEqual(limit);
      expect(cut.replace(/\.\.\. \[TRUNCATED\]$/, ""), `limit ${limit}`).not.toMatch(
        /<[A-Za-z/!?][^>]*$|<$/
      );
      const budget = sanitizeAgentOutput({ t: text }, { maxTotalChars: limit + 6 }) as {
        t?: string;
      };
      if (budget.t)
        expect(budget.t.replace(/\.\.\. \[TRUNCATED\]$/, "")).not.toMatch(/<[A-Za-z/!?][^>]*$|<$/);
    }
  });

  it("SVG `values` is decoded before it is split", () => {
    for (const payload of [
      '<svg><a><animate attributeName="href" values="&#106;avascript:alert(1)"/></a></svg>',
      '<svg><a><animate attributeName="href" values="x&#59javascript:alert(1)"/></a></svg>'
    ]) {
      const out = sanitizeAgentOutput(payload) as string;
      expect(out, payload).toContain('values="#blocked"');
      expect(liveAnywhere(out)).toEqual([]);
    }
  });

  it("`on` alone is not an event handler (`Record<K, on>` is kept)", () => {
    expect(sanitizeAgentOutput("type T = Record<K, on>")).toBe("type T = Record<K, on>");
    expect(sanitizeAgentOutput("<x on onclick=1>")).toBe("<x on>");
  });

  it("seeded differential fuzz: no script-capable output, idempotent", () => {
    const fragments = [
      "<",
      ">",
      "/",
      "=",
      '"',
      "'",
      " ",
      "\n",
      "<b x='",
      '<b x="',
      "</p title='",
      "-->",
      "--!>",
      "<!--",
      "<?",
      "<!",
      "<![CDATA[",
      "]]>",
      X,
      "<img src=x onerror=alert(1) ",
      "<a href=javascript:alert(1)>",
      " onclick=alert(1) ",
      'onx=""',
      "nerror=alert(1)",
      "<img o ",
      "<a hr ",
      "ef=javascript:alert(1)",
      "<scr",
      "ipt>",
      "<ifr",
      "ame ",
      "<script>",
      "</script>",
      "<svg>",
      "<title>",
      "</title>",
      "<textarea>",
      "</textarea>",
      "<xmp>",
      "</xmp>",
      "<style>",
      "</style>",
      "<noscript>",
      "<template>",
      "</template>",
      "<set attributeName=href to='&#106;avascript:x' ",
      '<animate values="x&#59javascript:x" ',
      " href='java&#9;script:x' ",
      "](javascript:alert(1))",
      "](<javascript:x>)",
      "<javascript:x>",
      "sk-abcdefghijklmnop",
      "(javascript:alert(1))",
      "https://a:",
      "@",
      "-----BEGIN PRIVATE KEY-----",
      "-----END PRIVATE KEY-----",
      "Bearer ",
      "eyJabcd.abcdef.abcd",
      "-eyJ",
      "x",
      "</p>",
      "<link ",
      "\u200b",
      "[a]: ",
      "> [b]: ",
      "\\",
      "<my_el onclick=x>",
      "<iframe>",
      "</iframe>",
      "<a<b"
    ];
    let seed = 0x5eed1234;
    const rnd = (): number => {
      seed ^= seed << 13;
      seed >>>= 0;
      seed ^= seed >> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed / 4294967296;
    };
    const failures: string[] = [];
    for (let i = 0; i < 6000; i += 1) {
      let input = "";
      for (let k = 2 + Math.floor(rnd() * 10); k > 0; k -= 1) {
        input += fragments[Math.floor(rnd() * fragments.length)];
      }
      const truncated = rnd() < 0.25;
      const options = truncated ? { maxOutputChars: 1 + Math.floor(rnd() * 60) } : {};
      const out = sanitizeAgentOutput(input, options) as string;
      const live = liveAnywhere(out);
      if (live.length > 0)
        failures.push(`live ${JSON.stringify(input)} -> ${JSON.stringify(out)} ${live}`);
      if (!truncated && sanitizeAgentOutput(out, options) !== out) {
        failures.push(`not idempotent ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });
});

describe("secrets", () => {
  // 1.7.0's value detectors, applied the way 1.7.0 applied them.
  const legacyRedact = (text: string): string =>
    text
      .replace(
        /\b((?:https?|wss?|ftps?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/)([^:@/\s]*):([^@/\s]+)@/gi,
        (_m, protocol: string) => `${protocol}[REDACTED]@`
      )
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
        "[REDACTED]"
      )
      .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/g, "[REDACTED]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "[REDACTED]")
      .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]")
      .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED]")
      .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "[REDACTED]")
      .replace(/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, "[REDACTED]")
      .replace(/\bAKIA[0-9A-Z]{12,}\b/g, "[REDACTED]");

  it("every secret shape 1.7.0 redacted is still redacted, in every context (incl. JWT after `-`)", () => {
    const secrets = [
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
      "eyJabcd.abcdef.ab",
      "eyJ-_-_.____.--",
      "eyJhbGci-OiJI.eyJz_dWIi.sig-nat_ure",
      "sk-abcdefghijklmnop",
      "sk-proj-abc_def-ghijklmnop",
      "Bearer abc.def~ghi+jkl/mno=",
      "sk_live_abcdefghijklmnop1234",
      "rk_test_ABCDEFGHIJKLMNOP",
      "xoxb-1234567890-abcdef",
      "AIzaSyA1234567890abcdefghijklmnopqrstu",
      "github_pat_11ABCDEFG0123456789_abcdef",
      "ghp_abcdefghijklmnopqrstu",
      "AKIAABCDEFGHIJKLMNOP",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
      "https://user:pa55word@example.com"
    ];
    const prefixes = [
      "",
      " ",
      "-",
      "--",
      "x-",
      "token-",
      "session-",
      "sb-access-",
      "a-b.c-",
      "_",
      "x_",
      "(",
      '"',
      "'",
      "=",
      ":",
      "/",
      ".",
      "\n",
      "<b>",
      "x",
      "1",
      "é",
      "[",
      "`",
      "eyJ-",
      "sk-"
    ];
    const suffixes = ["", " ", ".", "-", "_", ")", '"', "x", "<", ",", "\n", "é", "--", ".x"];
    const leaks: string[] = [];
    for (const secret of secrets) {
      for (const prefix of prefixes) {
        for (const suffix of suffixes) {
          const text = `${prefix}${secret}${suffix}`;
          const before = legacyRedact(text);
          if (before.includes(secret)) continue; // 1.7.0 did not redact this one either
          const after = sanitizeAgentOutput(text, {
            stripHtmlTags: false,
            maxOutputChars: 0
          }) as string;
          if (after.includes(secret) || after.includes(secret.slice(0, 12))) {
            leaks.push(`${JSON.stringify(text)} -> ${JSON.stringify(after)}`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it("JWT detection stays linear", () => {
    for (const text of [
      "eyJ-".repeat(50_000),
      "eyJaaaa.".repeat(25_000),
      "eyJaaaa.aaaa.".repeat(15_000)
    ]) {
      const started = performance.now();
      sanitizeAgentOutput(text, { maxTotalChars: 0, maxOutputChars: 0 });
      expect(performance.now() - started, text.slice(0, 8)).toBeLessThan(2_500);
    }
  });

  it("more key names and the Authorization: Basic header are redacted", () => {
    expect(
      sanitizeAgentOutput({
        pwd: "a",
        apiKeys: ["b"],
        accessTokens: ["c"],
        refreshTokens: ["d"],
        authTokens: ["e"],
        tokens: 1200,
        pin: "map-pin",
        otpEnabled: true
      })
    ).toEqual({
      pwd: "[REDACTED]",
      apiKeys: "[REDACTED]",
      accessTokens: "[REDACTED]",
      refreshTokens: "[REDACTED]",
      authTokens: "[REDACTED]",
      tokens: 1200,
      pin: "map-pin",
      otpEnabled: true
    });
    expect(sanitizeAgentOutput("Authorization: Basic dXNlcjpwYXNz== next")).toBe(
      "Authorization: Basic [REDACTED] next"
    );
    expect(sanitizeAgentOutput("Basic dXNlcjpwYXNz")).toBe("Basic dXNlcjpwYXNz");
  });
});

describe("Markdown regexes", () => {
  it("`](<` and `](<javascript:` stay linear", () => {
    for (const text of [
      "](<".repeat(70_000),
      "](<javascript:".repeat(15_000),
      "](<a".repeat(50_000)
    ]) {
      const started = performance.now();
      sanitizeAgentOutput(text, { maxTotalChars: 0, maxOutputChars: 0 });
      expect(performance.now() - started, text.slice(0, 6)).toBeLessThan(2_500);
    }
    expect(sanitizeAgentOutput("[x](<javascript:alert(1)>)")).toBe("[x](#blocked)");
  });
});

describe("Markdown destinations, Basic auth and trailing markup", () => {
  // Script-capable output after the browser's HTML parser has read it (jsdom):
  // dangerous elements, event-handler attributes, script URLs in URL attributes.
  const DANGEROUS_ELEMENTS = new Set(
    "script,iframe,frame,frameset,object,embed,applet,link,meta,base,style".split(",")
  );
  const URL_ATTRIBUTE =
    /^(?:.*:)?(href|src|action|formaction|data|to|from|by|values|poster|background)$/i;
  function liveIssues(html: string): string[] {
    const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}`, "text/html");
    const found: string[] = [];
    const walk = (root: ParentNode): void => {
      for (const el of Array.from(root.querySelectorAll("*"))) {
        const name = el.localName.toLowerCase();
        if (DANGEROUS_ELEMENTS.has(name) && el.closest("body")) found.push(`<${name}>`);
        for (const attr of Array.from(el.attributes)) {
          if (/^on[a-z]+$/i.test(attr.name)) found.push(`${name}@${attr.name}`);
          else if (URL_ATTRIBUTE.test(attr.name)) {
            const parts =
              attr.name.toLowerCase() === "values" ? attr.value.split(";") : [attr.value];
            for (const part of parts) {
              const url = part.replace(/^[\u0000-\u0020]+/, "").replace(/[\t\n\r]/g, "");
              if (/^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml)/i.test(url)) {
                found.push(`${name}@${attr.name}=script-url`);
              }
            }
          }
        }
        if (el instanceof HTMLTemplateElement) walk(el.content);
      }
    };
    walk(doc);
    return found;
  }
  /** Live on its own, and when embedded in a page that has quotes later on. */
  function liveAnywhere(output: string): string[] {
    return [
      ...liveIssues(output),
      ...liveIssues(`<div>${output}</div><p class="a" title='b'>x</p>`)
    ];
  }
  const md = (text: string) =>
    sanitizeAgentOutput(text, { maxTotalChars: 0, maxOutputChars: 0 }) as string;
  // Independent check (no renderer is a dev dependency): every destination start
  // in the output must not begin with a script URL once entities, backslash
  // escapes and whitespace are removed; no `<scheme:` autolink may be one either.
  function scriptDestinations(out: string): string[] {
    const found: string[] = [];
    const decode = (raw: string) =>
      raw
        .replace(/&colon;?/gi, ":")
        .replace(/&(?:tab|newline);?/gi, "")
        .replace(/&#x([0-9a-f]+);?/gi, (_m, h: string) =>
          String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff))
        )
        .replace(/&#(\d+);?/g, (_m, d: string) =>
          String.fromCodePoint(Math.min(Number(d), 0x10ffff))
        )
        .replace(/\\([!-/:-@[-`{-~])/g, "$1")
        .replace(/[\u0000-\u0020]+/g, "");
    const bad =
      /^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i;
    for (const m of out.matchAll(/\](?:\(\s*|:[ \t]*\n?[ \t]*)(?:<([^\n>]*)|(\S*))/g)) {
      if (bad.test(decode(m[1] ?? m[2]!))) found.push(m[0]);
    }
    for (const m of out.matchAll(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/g)) {
      if (bad.test(decode(m[1]!))) found.push(m[0]);
    }
    return found;
  }

  it("every destination is checked on its own", () => {
    for (const payload of [
      "[x](<&#106;avascript:alert(1) //\\<>)",
      "[x]: <&#106;avascript:alert(1) //\\<>\n\n[x]",
      "[x]" +
        "(<&#106;avascript:alert(1) //]".repeat(5) +
        "(<&#106;avascript:alert(1) //>" +
        ">>>>>)",
      "a]([x](javascript&colon;alert(1))",
      "[a\\]b]: javascript&colon;alert(1)\n\n[a\\]b]",
      "![i](<\tjava\\script:alert(1)>)",
      `[x](<${" ".repeat(300)}javascript:alert(1)>)`
    ]) {
      const out = md(payload);
      expect(scriptDestinations(out), `${payload} -> ${out}`).toEqual([]);
      expect(md(out), payload).toBe(out);
    }
    expect(md("[x](<&#106;avascript:alert(1) //\\<>)")).toBe(
      "[x](#blocked &#106;avascript:alert(1) //\\<>)"
    );
  });

  it("the round limit fails closed", () => {
    const opts = { stripHtmlTags: true, redactSecrets: true, placeholder: "[REDACTED]" };
    // `sk-` + placeholder rounds: the first round changes the text, so a limit
    // of 1 cannot confirm it; whatever is left is neutralised.
    const input = "<b>x</b> [a](https://e) <https://e> [r]: /p sk-abcdefghijklmnopqrstuvwx";
    const out = redactAndScrub(input, opts, 1);
    expect(out).not.toMatch(/<|\]\(|\]:/);
    expect(out).toContain("&lt;b>x&lt;/b>");
    expect(out).toContain("[a]\\(https://e)");
    expect(out).toContain("[r]\\: /p");
    expect(redactAndScrub(input, opts)).toBe(sanitizeAgentOutput(input));
    // Without a limit problem the result is unchanged.
    expect(redactAndScrub("[a](https://e) <b>x</b>", opts)).toBe("[a](https://e) <b>x</b>");
  });

  it("Basic runs last, whole URL-safe values, prose kept", () => {
    for (const token of [
      "github_pat_11ABCDEFG0123456789",
      "xoxb-1234567890-abcdefghij",
      "Bearer abcdef123456",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "sk-abcdefghijklmnopqrstuvwx"
    ]) {
      expect(sanitizeAgentOutput(`Authorization: Basic ${token} next`), token).toMatch(
        /^Authorization: Basic (?:Bearer )?\[REDACTED\] next$/
      );
    }
    expect(sanitizeAgentOutput("Authorization: Basic YWQ6bWk_Pn5-_w end")).toBe(
      "Authorization: Basic [REDACTED] end"
    );
    expect(sanitizeAgentOutput("Authorization: Basic dXNlcjpwYXNz== next")).toBe(
      "Authorization: Basic [REDACTED] next"
    );
    for (const prose of [
      "Authorization: Basic auth is required",
      'Authorization: Basic realm="x"',
      "Authorization: Basic credentials",
      "Basic dXNlcjpwYXNz"
    ]) {
      expect(sanitizeAgentOutput(prose)).toBe(prose);
    }
  });

  it("a trailing bare `<` is escaped (cannot join the next output)", () => {
    const first = sanitizeAgentOutput("a <") as string;
    expect(first).toBe("a &lt;");
    expect(sanitizeAgentOutput("x <b>", { maxOutputChars: 3 })).not.toMatch(/<$/);
    expect(liveAnywhere(first + "img src=x onerror=alert(1)>")).toEqual([]);
    expect(sanitizeAgentOutput("a < b")).toBe("a < b");
    // Truncation neither ends on `<` nor cuts an `&lt;` in half.
    expect(sanitizeAgentOutput("a <", { maxTotalChars: 5 })).toBe("a ");
    expect(sanitizeAgentOutput("< x<button", { maxTotalChars: 5 })).not.toMatch(/[<&]$/);
  });

  it("destinations after CRLF/CR line breaks and block-quote markers are checked", () => {
    for (const text of [
      "[x]:\r\njavascript:alert(1)\r\n\r\n[x]",
      "[x]:\rjavascript:alert(1)\r\r[x]",
      "> [x]:\n> javascript:alert(1)\n\n[x]",
      "> [x](\n> javascript:alert(1))",
      "> > [x]:\r\n> > <javascript:alert(1)>\r\n\r\n[x]"
    ]) {
      const out = sanitizeAgentOutput(text) as string;
      expect(out, JSON.stringify(text)).toContain("#blocked");
      expect(sanitizeAgentOutput(out)).toBe(out);
    }
    const safe = "> [x]:\r\n> https://example.com\r\n\r\n[x]";
    expect(sanitizeAgentOutput(safe)).toBe(safe);
  });

  it("a scheme padded past the destination cap is blocked", () => {
    for (const pad of [" ", "\t"]) {
      for (const n of [255, 256, 257, 400]) {
        const out = sanitizeAgentOutput(`[x](<${pad.repeat(n)}javascript:alert(1) \\<>)`);
        expect(out, `${JSON.stringify(pad)} x ${n}`).toContain("#blocked ");
      }
    }
  });

  it("escaping a trailing `<` never exceeds maxOutputChars", () => {
    expect(sanitizeAgentOutput("a <", { maxOutputChars: 3 })).toBe("a ");
    expect(sanitizeAgentOutput("a <", { maxOutputChars: 6 })).toBe("a &lt;");
    for (const [text, max] of [
      ["a<<", 3],
      ["xx<<<yyyy", 5],
      ["<<<<", 4],
      ["a <<<<", 30]
    ] as const) {
      const out = sanitizeAgentOutput(text, { maxOutputChars: max }) as string;
      expect(out.length, text).toBeLessThanOrEqual(max);
      expect(out, text).not.toMatch(/<$/);
      expect(liveAnywhere(`${out}img src=x onerror=alert(1)>`), text).toEqual([]);
      for (let total = 3; total < 24; total += 1) {
        expect(
          String(sanitizeAgentOutput(text, { maxTotalChars: total })),
          `${text} total ${total}`
        ).not.toMatch(/<$/);
      }
    }
  });

  it("new destination checks stay linear", () => {
    for (const text of [
      "](< ".repeat(50_000),
      "](<&#0".repeat(30_000),
      "]:\n<".repeat(50_000),
      "]( ".repeat(60_000),
      `](<${"\t".repeat(200_000)}`,
      "]:\r\n> ".repeat(40_000)
    ]) {
      const started = performance.now();
      md(text);
      expect(performance.now() - started, JSON.stringify(text.slice(0, 6))).toBeLessThan(
        // Generous: the quadratic versions took 4-18 s; a loaded CI runner must not fail this.
        2_500
      );
    }
  });

  it("seeded Markdown fuzz: no script destination, idempotent", () => {
    let seed = 0x6d2b79f5;
    const rnd = () => {
      seed ^= seed << 13;
      seed >>>= 0;
      seed ^= seed >> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed / 4294967296;
    };
    const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
    const js = [
      "javascript:alert(1)",
      "&#106;avascript:alert(1)",
      "javascript&colon;a",
      "javascript\\:a",
      "&#x6a;avascript&#58;a",
      "JAVA\tSCRIPT:a",
      "data:text/html,x"
    ];
    const parts = [
      "[x]",
      "[x](",
      "](",
      "]: ",
      "<",
      ">",
      ")",
      "(",
      " ",
      "\n",
      "\\<",
      "\\>",
      "\\(",
      "\\)",
      "\\]",
      "//",
      '"t"',
      "> ",
      "- ",
      "`",
      "<b>",
      '<b onx="">',
      "&lt;",
      "<!-- -->",
      "a",
      "\t",
      "![i](",
      "sk-abcdefghijklmnopqrstu"
    ];
    for (let n = 0; n < 4000; n += 1) {
      let s = pick(["[x](", "[x](<", "[x]: <", "[x]: ", "", "![a]("]) + pick(js);
      for (let i = Math.floor(rnd() * 10); i--; ) s += rnd() < 0.2 ? pick(js) : pick(parts);
      s += pick([")", ">)", "", ">\n\n[x]", "\n\n[x]"]);
      const out = md(s);
      expect(scriptDestinations(out), `${JSON.stringify(s)} -> ${JSON.stringify(out)}`).toEqual([]);
      expect(md(out), JSON.stringify(s)).toBe(out);
    }
  });
});

describe("sanitizeAgentOutput", () => {
  const timed = (fn: () => unknown): number => {
    const started = performance.now();
    fn();
    return performance.now() - started;
  };

  it("stays linear on adversarial keys and strings", () => {
    // Sensitive-key matching was cubic in the number of words in a key.
    const key = "a_".repeat(2000);
    expect(timed(() => sanitizeAgentOutput({ [key]: 1 }, { maxTotalChars: 0 }))).toBeLessThan(250);
    for (const text of [
      "eyJ-".repeat(20_000), // JWT detector restarted at every `-`
      "<!--".repeat(20_000), // unterminated comments
      "<script>".repeat(15_000), // unclosed blocks
      "<scr".repeat(6_000) + "<script>" + "ipt>".repeat(6_000) // one reassembly per pass
    ]) {
      expect(
        timed(() => sanitizeAgentOutput(text, { maxTotalChars: 0 })),
        text.slice(0, 8)
      ).toBeLessThan(250);
    }
    const big = new Uint8Array(5_000_000);
    expect(timed(() => sanitizeAgentOutput({ big }))).toBeLessThan(250);
  });

  it("same redaction and HTML results as before", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    expect(sanitizeAgentOutput(`token ${jwt}.`)).toBe("token [REDACTED].");
    expect(sanitizeAgentOutput(`(${jwt})`)).toBe("([REDACTED])");
    expect(
      sanitizeAgentOutput({ user_api_key: "x", userCreditCardNo: "y", secretary: "z" })
    ).toEqual({
      user_api_key: "[REDACTED]",
      userCreditCardNo: "[REDACTED]",
      secretary: "z"
    });
    expect(
      sanitizeAgentOutput(
        "a<!-- c -->b<SCRIPT x>bad()</script >c<scr<script>ipt>d<link rel=x><!-- open"
      )
    ).toBe("abcd<!-- open");
    expect(sanitizeAgentOutput(new Uint8Array([1, 2]))).toEqual({ 0: 1, 1: 2 });
  });

  it("a custom placeholder is inserted literally", () => {
    const out = sanitizeAgentOutput("key sk-abcdefghijklmnop and Bearer abcdefghijk1 end", {
      redactedPlaceholder: "<$&$'>"
    });
    expect(out).toBe("key <$&$'> and <$&$'> end");
  });

  it("truncation respects the limit and never splits a surrogate pair", () => {
    expect(sanitizeAgentOutput("hello world", { maxOutputChars: 5 })).toBe("hello");
    const cut = sanitizeAgentOutput("ab" + "😀".repeat(20), { maxOutputChars: 18 }) as string;
    expect(cut.length).toBeLessThanOrEqual(18);
    expect(cut).toBe("ab... [TRUNCATED]");
    expect(sanitizeAgentOutput({ t: "😀".repeat(40) }, { maxTotalChars: 30 })).toEqual({
      t: "😀".repeat(3) + "... [TRUNCATED]"
    });
  });

  it("HTML scrubbing follows the browser's tag parsing", () => {
    // Parse the scrubbed output like a browser and look for live handlers / script URLs.
    const live = (html: string): string[] => {
      const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
      const found: string[] = [];
      for (const el of Array.from(doc.querySelectorAll("*"))) {
        for (const attr of Array.from(el.attributes)) {
          if (/^on/i.test(attr.name) || /^\s*javascript:/i.test(attr.value)) {
            found.push(`${el.localName}[${attr.name}]`);
          }
        }
      }
      return found;
    };
    for (const payload of [
      '<?x <a title="?><img src=x onerror=alert(1)>">',
      '<!x <a title="><img src=x onerror=alert(1)>">',
      '</ <a title="><img src=x onerror=alert(1)>">',
      '<xmp><img title="</xmp><img src=x onerror=alert(1)>">',
      '<textarea><img title="</textarea><img src=x onerror=alert(1)>">',
      '<noembed><img title="</noembed><img src=x onerror=alert(1)>">',
      "<a onclick=alert(1) title=x<y>click</a>",
      '<a onclick=alert(1) x">click</a>',
      "<img src=x onerror=alert(1) '>",
      "<my_el onclick=alert(1)>click</my_el>",
      "<x.y onclick=alert(1)>click</x.y>",
      '<svg><a><set attributeName="href" to="javascript:alert(1)"/></a></svg>',
      '<svg><a><animate attributeName="href" values="#a;javascript:alert(1)"/></a></svg>'
    ]) {
      const out = sanitizeAgentOutput(payload) as string;
      expect(live(out), `${payload} -> ${out}`).toEqual([]);
    }
    // Unchanged where there was nothing to scrub; quoted `<`/`>` become entities.
    expect(sanitizeAgentOutput('<a href="/x" title="a > b">ok</a>')).toBe(
      '<a href="/x" title="a &gt; b">ok</a>'
    );
    expect(sanitizeAgentOutput("<svg/onload=alert(1)>")).toBe("<svg>");
    // An unquoted value runs to whitespace or `>`: here `onerror=...` is part of src.
    expect(sanitizeAgentOutput("<img/src=x/onerror=alert(1)>")).toBe(
      "<img/src=x/onerror=alert(1)>"
    );
    expect(sanitizeAgentOutput("if a <b and c> d")).toBe("if a <b and c> d");
  });

  it("Markdown autolinks, escaped schemes and nested reference definitions are blocked", () => {
    expect(sanitizeAgentOutput("see <javascript:alert(1)> or <https://example.com>")).toBe(
      "see <#blocked> or <https://example.com>"
    );
    expect(sanitizeAgentOutput("[x](javascript\\:alert(1))")).toBe("[x](#blocked)");
    expect(sanitizeAgentOutput("> [x]: javascript:alert(1)\n\n[x]")).toBe("> [x]: #blocked\n\n[x]");
    expect(sanitizeAgentOutput("- [x]: javascript:alert(1)")).toBe("- [x]: #blocked");
    expect(sanitizeAgentOutput("> [x]: https://example.com")).toBe("> [x]: https://example.com");
  });
});

describe("line breaks in quoted attributes", () => {
  it.each(["\n", "\r\n", "\r"])(
    "%j is encoded, so Markdown cannot open a block inside the quotes",
    (nl) => {
      const out = sanitizeAgentOutput(
        `<div title="${nl}${nl}[a](x/onclick=fired=1//)">hi</div>`
      ) as string;
      expect(out).not.toMatch(/[\r\n]/);
      expect(sanitizeAgentOutput(out)).toBe(out);
      const el = new DOMParser().parseFromString(out, "text/html").querySelector("div")!;
      expect(el.title).toBe("\n\n[a](x/onclick=fired=1//)");
      expect(el.textContent).toBe("hi");
    }
  );
});

describe("2.0: keys and approval prompts", () => {
  it("keys that become equal once cleaned never overwrite each other", () => {
    const expected = { amount: 99, "amount (2)": 1 };
    expect(sanitizeAgentOutput(JSON.parse('{"amount":99,"amount<script></script>":1}'))).toEqual(
      expected
    );
    // The unchanged key keeps its name, whatever the order
    expect(sanitizeAgentOutput(JSON.parse('{"amount<script></script>":1,"amount":99}'))).toEqual(
      expected
    );
    expect(sanitizeAgentOutput({ "a\u200B": 1, "a (2)": 2, a: 3, "a\u200B\u200B": 4 })).toEqual({
      "a (3)": 1,
      "a (2)": 2,
      a: 3,
      "a (4)": 4
    });
    expect(
      sanitizeAgentOutput(
        new Map<unknown, unknown>([
          [1, "x"],
          ["1", "y"]
        ])
      )
    ).toEqual({
      1: "x",
      "1 (2)": "y"
    });
  });

  it("many colliding keys stay linear", () => {
    const value = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, i) => [
        // The index in invisible binary digits: every key becomes "a" once cleaned.
        `a${i.toString(2).replace(/0/g, "\u200B").replace(/1/g, "\u2060")}`,
        i
      ])
    );
    const started = performance.now();
    const result = sanitizeAgentOutput(value, { maxTotalChars: 0 });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(Object.keys(result as object)).toHaveLength(20_000);
  });

  const schema = {
    type: "object",
    properties: {
      amount: { type: "number" },
      to: { type: "string" },
      order: { $ref: "#/$defs/order" }
    },
    $defs: { order: { type: "object", properties: { total: { type: "number" } } } }
  };

  it("fillers cannot push declared arguments out of an approval prompt", () => {
    const filler = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, i) => [`filler${i}`, "x".repeat(9_000)])
    );
    const shown = sanitizeArgsForPrompt(
      { ...filler, to: "y".repeat(50_000), order: { ...filler, total: 7 }, amount: 99 },
      schema
    );
    const args = shown.args as Record<string, unknown>;
    expect(args.amount).toBe(99);
    expect((args.order as Record<string, unknown>).total).toBe(7);
    expect(String(args.to).length).toBeGreaterThan(1_000);
    expect(JSON.stringify(args).length).toBeLessThan(33_000);
    expect(shown.omittedCount).toBeGreaterThan(5_000);
    expect(shown.omitted).toHaveLength(20);
    expect(shown.omitted.every((path) => path.length < 130)).toBe(true);
  });

  it("lists omitted declared arguments before undeclared ones", () => {
    const names = Array.from({ length: 30 }, (_, i) => `field${i}`);
    const properties = Object.fromEntries(names.map((name) => [name, { type: "string" }]));
    const args = Object.fromEntries([
      ...Array.from({ length: 50 }, (_, i) => [`filler${i}`, "x"]),
      ...names.map((name) => [name, "y".repeat(100)])
    ]);
    const shown = sanitizeArgsForPrompt(args, { properties } as never, { maxTotalChars: 1_000 });
    expect(shown.omitted.slice(0, 5)).toEqual(names.slice(25));
    expect(shown.omittedCount).toBe(55);
  });

  it("small arguments are shown whole, in their order, with undeclared ones", () => {
    const args = { note: "n", order: { a: [1, { b: "c" }], total: 7 }, amount: 5, password: "p" };
    const shown = sanitizeArgsForPrompt(args, schema);
    expect(shown).toEqual({
      args: { ...args, password: "[REDACTED]" },
      omitted: [],
      omittedCount: 0
    });
    expect(Object.keys(shown.args as object)).toEqual(Object.keys(args));
    expect(sanitizeArgsForPrompt("text")).toMatchObject({ args: "text", omittedCount: 0 });
    const cyclic: Record<string, unknown> = { amount: 1 };
    cyclic.self = cyclic;
    expect(sanitizeArgsForPrompt(cyclic, schema, { maxTotalChars: 0 }).args).toEqual({
      amount: 1,
      self: "[Circular]"
    });
    expect(sanitizeArgsForPrompt({ list: Array(150).fill(1) }, schema)).toMatchObject({
      omitted: ["list[100...]"],
      omittedCount: 50
    });
  });
});

describe("2.0: redaction", () => {
  it("acronym and one-word key names", () => {
    const names =
      "DBPassword CSRFToken AWSSecretKey JWTToken myAPISecret accesstoken authtoken refreshtoken clientsecret OAuthToken";
    for (const name of names.split(" ")) {
      expect(sanitizeAgentOutput({ [name]: "v" }), name).toEqual({ [name]: "[REDACTED]" });
    }
    expect(sanitizeAgentOutput({ ["A".repeat(100_000)]: 1 }, { maxTotalChars: 0 })).toBeDefined();
  });

  it("keeps values that are not secrets", () => {
    const data = {
      token_count: 123,
      tokenUsage: { total: 5 },
      nextPageToken: "p2",
      passwordResetRequired: true,
      hasPassword: false,
      cookieConsent: "all",
      authProvider: "google",
      OAuthProvider: "github",
      tokenExpiresAt: "2026-01-01",
      s_id: 7,
      password: null
    };
    expect(sanitizeAgentOutput(data)).toEqual(data);
    // `redactKeys` has no exceptions
    expect(
      sanitizeAgentOutput({ token_count: 1, vip: true }, { redactKeys: ["token", "vip"] })
    ).toEqual({ token_count: "[REDACTED]", vip: "[REDACTED]" });
    expect(
      sanitizeAgentOutput({ password: 1234, pageToken: "x", tokenUsage: { apiKey: "k" } })
    ).toEqual({
      password: "[REDACTED]",
      pageToken: "[REDACTED]",
      tokenUsage: { apiKey: "[REDACTED]" }
    });
    for (const text of [
      "The bearer should present ID",
      "Bearer authentication.",
      "/sk/sk-bratislava-okolie",
      'class="sk-loading-spinner"',
      "ASIAPACIFICREGIONAL",
      "password=getPassword()",
      "redis://localhost:6379/0 me@example.com",
      "https://x.com/a:b@c",
      '{"token_count":"12","name":"Ada"}'
    ]) {
      expect(sanitizeAgentOutput(text), text).toBe(text);
    }
    expect(sanitizeAgentOutput("Authorization: Bearer abcdefghijk")).toBe(
      "Authorization: [REDACTED]"
    );
  });

  it("more secret formats, in text and in keys", () => {
    const r = "[REDACTED]";
    const cases: Array<[string, string]> = [
      ["ASIAIOSFODNN7EXAMPLE", r],
      ["glpat-abcdefghij1234567890", r],
      ["npm_abcdefghijklmnopqrstuvwxyz0123456789", r],
      ["whsec_abcdefghijklmnopqrstuvwx", r],
      [`hf_${"aB3xY".repeat(6)}abcd`, r],
      [`SG.${"aB3-_9xZ12".repeat(2)}ab.${"aB3-_9xZ12".repeat(4)}abc`, r],
      [`dop_v1_${"0123456789abcdef".repeat(4)}`, r],
      [`sb_secret_${"aB3_9xZ12-".repeat(3)}a`, r],
      ["hf_hub_download_and_cache_model_files", "hf_hub_download_and_cache_model_files"],
      ["xapp-1-A0123456789-abc", r],
      ["rediss://u:pw@h", `rediss://${r}@h`],
      ["amqp://u:pw@h/v", `amqp://${r}@h/v`],
      ["https://u:p@ss@h/x", `https://${r}@h/x`],
      ["postgres://u:p/w@h/db", `postgres://${r}@h/db`],
      ["Server=x;password=hunter2secret;", `Server=x;password=${r};`],
      ['{"password": "hun\\"ter2", "a": "b"}', `{"password": "${r}", "a": "b"}`]
    ];
    for (const [text, expected] of cases) {
      expect(sanitizeAgentOutput(text), text).toBe(expected);
      expect(sanitizeAgentOutput(expected), expected).toBe(expected);
    }
    expect(sanitizeAgentOutput({ ghp_abcdefghijklmnop1234: 1 })).toEqual({ [r]: 1 });
    expect(sanitizeAgentOutput(Symbol("<img src=x onerror=alert(1)>"))).toBe("Symbol(<img src=x>)");
  });

  it("GitHub installation tokens that contain a JWT", () => {
    const part = (n: number) => "aB3-_9xZ".repeat(n);
    for (const jwt of [
      `eyJ${part(4)}.${part(40)}.${part(10)}Q`,
      `12345_eyJ${part(4)}.${part(40)}.${part(10)}Q`
    ]) {
      expect(sanitizeAgentOutput(`token ghs_${jwt}.`)).toBe("token [REDACTED].");
      expect(sanitizeAgentOutput(`GITHUB_TOKEN=ghs_${jwt} next`)).toBe(
        "GITHUB_TOKEN=[REDACTED] next"
      );
    }
    expect(sanitizeAgentOutput("call ghs_client.get()")).toBe("call ghs_client.get()");
    const start = performance.now();
    sanitizeAgentOutput("-ghs_".repeat(40_000), { maxOutputChars: 1e6, maxTotalChars: 1e6 });
    sanitizeAgentOutput(`ghs_${".".repeat(200_000)}`, { maxOutputChars: 1e6, maxTotalChars: 1e6 });
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it("the new detectors stay linear", () => {
    for (const unit of [
      "redis://a:",
      "https://a:b@",
      '"a":"',
      '"a":"\\',
      "password=",
      "ASIA",
      "Bearer ",
      "sk-a-",
      "authorization: Bearer a"
    ]) {
      const started = performance.now();
      sanitizeAgentOutput(unit.repeat(200_000 / unit.length), {
        maxTotalChars: 0,
        maxOutputChars: 0
      });
      expect(performance.now() - started, unit).toBeLessThan(2_500);
    }
  });
});

describe("2.0: invisible characters", () => {
  it("removes hidden characters from values and keys", () => {
    const hidden = "\u00AD\u034F\u061C\u115F\u180E\u3164\uFFA0\u{E0041}\u{E0100}\u{E01EF}";
    expect(sanitizeAgentOutput({ [`a${hidden}b`]: `c${hidden}d` })).toEqual({ ab: "cd" });
  });

  it("keeps joiners that emoji and scripts need, and only those", () => {
    for (const text of [
      "👨\u200D👩\u200D👧",
      "👩🏽\u200D🦰",
      "❤\uFE0F\u200D🔥",
      "می\u200Cخواهم",
      "क्\u200Dष"
    ]) {
      expect(sanitizeAgentOutput(text)).toBe(text);
    }
    expect(sanitizeAgentOutput("a\u200Cb 😀\u200C😀 می\u200C\u200Cخ ب\u200D")).toBe(
      "ab 😀😀 میخ ب"
    );
    for (const joiner of ["\u200C", "\u200D"]) {
      expect(sanitizeAgentOutput(`<scr${joiner}ipt>x</scr${joiner}ipt>`)).toBe("");
      expect(sanitizeAgentOutput(`[a](java${joiner}script:x)`)).toBe("[a](#blocked)");
      expect(sanitizeAgentOutput(`<img o${joiner}nerror=x>`)).toBe("<img>");
    }
  });

  it("named entities cannot spell a script URL", () => {
    expect(sanitizeAgentOutput('<a href="data:text&sol;html,x">y</a>')).toBe(
      '<a href="#blocked">y</a>'
    );
    expect(sanitizeAgentOutput('<a href="data:image/svg&plus;xml,x">y</a>')).toBe(
      '<a href="#blocked">y</a>'
    );
    expect(sanitizeAgentOutput("[x](data:text&sol;html,y)")).not.toContain("](data:");
  });
});
