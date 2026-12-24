import { describe, expect, it } from "vitest";
import { sanitizeAgentOutput } from "../index";
import { redactAndScrub } from "../core/sanitize";

// Script-capable output after the browser's HTML parser has read it (jsdom):
// dangerous elements, event-handler attributes, script URLs in URL attributes.
const DANGEROUS_ELEMENTS = new Set(
  "script,iframe,frame,frameset,object,embed,applet,link,meta,base,style".split(",")
);
const URL_ATTRIBUTE = /^(?:.*:)?(href|src|action|formaction|data|to|from|by|values|poster|background)$/i;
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
          const parts = attr.name.toLowerCase() === "values" ? attr.value.split(";") : [attr.value];
          for (const part of parts) {
            // eslint-disable-next-line no-control-regex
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

describe("1.7.1 fourth review pass: follow-up (sanitizer)", () => {
  describe("HTML scrubbing", () => {
    it("F1. an unterminated tag does not switch scrubbing off for the rest (title, end tag, comment, CDATA, raw text)", () => {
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

    it("F2. removing an attribute never joins its neighbours", () => {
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

    it("F3. scrubbing is the last step: Markdown, redaction, placeholders and truncation cannot reopen a tag", () => {
      for (const payload of [
        "<img x=](<javascript:> src=x onerror=alert(1) y=z>",
        "<img src=x title='-----BEGIN PRIVATE KEY-----'><b title=\"-----END PRIVATE KEY----- ' onerror=alert(1) x=y\">z",
        "<a title=\"https://a:\"id='@\"onmouseover=alert(1) x=\"y\"'>",
        "sk-abcdefghijklmnop(javascript:alert(1))"
      ]) {
        const out = sanitizeAgentOutput(payload) as string;
        expect(liveAnywhere(out), `${payload} -> ${out}`).toEqual([]);
      }
      // `[REDACTED]` + `(javascript:...)` must not become a Markdown script link.
      expect(sanitizeAgentOutput("sk-abcdefghijklmnop(javascript:alert(1))")).toBe("[REDACTED](#blocked)");

      // A custom placeholder with markup, in values and for sensitive keys.
      const evil = { redactedPlaceholder: "<img src=x onerror=alert(1)>" };
      const out = sanitizeAgentOutput(
        { password: "x", note: "key sk-abcdefghijklmnop", re: /<img src=x onerror=alert(1)>/ },
        evil
      ) as Record<string, string>;
      for (const value of Object.values(out)) expect(liveAnywhere(String(value)), value).toEqual([]);
      // Keys are page data too.
      const keyed = sanitizeAgentOutput({ "<img src=x onerror=alert(1)>": 1 }) as Record<string, unknown>;
      for (const key of Object.keys(keyed)) expect(liveAnywhere(key), key).toEqual([]);

      // Truncation never leaves half a tag, at any length.
      const text = "intro <a href=/x title='a b c'>link</a> and <img src=x alt=\"y z\"> end";
      for (let limit = 1; limit <= text.length + 20; limit += 1) {
        const cut = sanitizeAgentOutput(text, { maxOutputChars: limit }) as string;
        expect(cut.length, `limit ${limit}`).toBeLessThanOrEqual(limit);
        expect(cut.replace(/\.\.\. \[TRUNCATED\]$/, ""), `limit ${limit}`).not.toMatch(/<[A-Za-z/!?][^>]*$|<$/);
        const budget = sanitizeAgentOutput({ t: text }, { maxTotalChars: limit + 6 }) as { t?: string };
        if (budget.t) expect(budget.t.replace(/\.\.\. \[TRUNCATED\]$/, "")).not.toMatch(/<[A-Za-z/!?][^>]*$|<$/);
      }
    });

    it("F4. SVG `values` is decoded before it is split", () => {
      for (const payload of [
        '<svg><a><animate attributeName="href" values="&#106;avascript:alert(1)"/></a></svg>',
        '<svg><a><animate attributeName="href" values="x&#59javascript:alert(1)"/></a></svg>'
      ]) {
        const out = sanitizeAgentOutput(payload) as string;
        expect(out, payload).toContain('values="#blocked"');
        expect(liveAnywhere(out)).toEqual([]);
      }
    });

    it("F5. `on` alone is not an event handler (`Record<K, on>` is kept)", () => {
      expect(sanitizeAgentOutput("type T = Record<K, on>")).toBe("type T = Record<K, on>");
      expect(sanitizeAgentOutput("<x on onclick=1>")).toBe("<x on>");
    });

    it("F6. seeded differential fuzz: no script-capable output, idempotent", () => {
      const fragments = [
        "<", ">", "/", "=", '"', "'", " ", "\n", "<b x='", '<b x="', "</p title='", "-->", "--!>", "<!--",
        "<?", "<!", "<![CDATA[", "]]>", X, "<img src=x onerror=alert(1) ", "<a href=javascript:alert(1)>",
        " onclick=alert(1) ", 'onx=""', "nerror=alert(1)", "<img o ", "<a hr ", "ef=javascript:alert(1)",
        "<scr", "ipt>", "<ifr", "ame ", "<script>", "</script>", "<svg>", "<title>", "</title>",
        "<textarea>", "</textarea>", "<xmp>", "</xmp>", "<style>", "</style>", "<noscript>", "<template>",
        "</template>", "<set attributeName=href to='&#106;avascript:x' ", '<animate values="x&#59javascript:x" ',
        " href='java&#9;script:x' ", "](javascript:alert(1))", "](<javascript:x>)", "<javascript:x>",
        "sk-abcdefghijklmnop", "(javascript:alert(1))", "https://a:", "@", "-----BEGIN PRIVATE KEY-----",
        "-----END PRIVATE KEY-----", "Bearer ", "eyJabcd.abcdef.abcd", "-eyJ", "x", "</p>", "<link ",
        "\u200b", "[a]: ", "> [b]: ", "\\", "<my_el onclick=x>", "<iframe>", "</iframe>", "<a<b"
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
        if (live.length > 0) failures.push(`live ${JSON.stringify(input)} -> ${JSON.stringify(out)} ${live}`);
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
        .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
        .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/g, "[REDACTED]")
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "[REDACTED]")
        .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
        .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
        .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]")
        .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED]")
        .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "[REDACTED]")
        .replace(/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, "[REDACTED]")
        .replace(/\bAKIA[0-9A-Z]{12,}\b/g, "[REDACTED]");

    it("S1. every secret shape 1.7.0 redacted is still redacted, in every context (incl. JWT after `-`)", () => {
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
      const prefixes = ["", " ", "-", "--", "x-", "token-", "session-", "sb-access-", "a-b.c-", "_", "x_",
        "(", '"', "'", "=", ":", "/", ".", "\n", "<b>", "x", "1", "é", "[", "`", "eyJ-", "sk-"];
      const suffixes = ["", " ", ".", "-", "_", ")", '"', "x", "<", ",", "\n", "é", "--", ".x"];
      const leaks: string[] = [];
      for (const secret of secrets) {
        for (const prefix of prefixes) {
          for (const suffix of suffixes) {
            const text = `${prefix}${secret}${suffix}`;
            const before = legacyRedact(text);
            if (before.includes(secret)) continue; // 1.7.0 did not redact this one either
            const after = sanitizeAgentOutput(text, { stripHtmlTags: false, maxOutputChars: 0 }) as string;
            if (after.includes(secret) || after.includes(secret.slice(0, 12))) {
              leaks.push(`${JSON.stringify(text)} -> ${JSON.stringify(after)}`);
            }
          }
        }
      }
      expect(leaks).toEqual([]);
    });

    it("S2. JWT detection stays linear", () => {
      for (const text of ["eyJ-".repeat(50_000), "eyJaaaa.".repeat(25_000), "eyJaaaa.aaaa.".repeat(15_000)]) {
        const started = performance.now();
        sanitizeAgentOutput(text, { maxTotalChars: 0, maxOutputChars: 0 });
        expect(performance.now() - started, text.slice(0, 8)).toBeLessThan(2_500);
      }
    });

    it("S3. more key names and the Authorization: Basic header are redacted", () => {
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
    it("M1. `](<` and `](<javascript:` stay linear", () => {
      for (const text of ["](<".repeat(70_000), "](<javascript:".repeat(15_000), "](<a".repeat(50_000)]) {
        const started = performance.now();
        sanitizeAgentOutput(text, { maxTotalChars: 0, maxOutputChars: 0 });
        expect(performance.now() - started, text.slice(0, 6)).toBeLessThan(2_500);
      }
      expect(sanitizeAgentOutput("[x](<javascript:alert(1)>)")).toBe("[x](#blocked)");
    });
  });

  describe("second review", () => {
    const md = (text: string) => sanitizeAgentOutput(text, { maxTotalChars: 0, maxOutputChars: 0 }) as string;
    // Independent check (no renderer is a dev dependency): every destination start
    // in the output must not begin with a script URL once entities, backslash
    // escapes and whitespace are removed; no `<scheme:` autolink may be one either.
    function scriptDestinations(out: string): string[] {
      const found: string[] = [];
      const decode = (raw: string) =>
        raw
          .replace(/&colon;?/gi, ":")
          .replace(/&(?:tab|newline);?/gi, "")
          .replace(/&#x([0-9a-f]+);?/gi, (_m, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
          .replace(/&#(\d+);?/g, (_m, d: string) => String.fromCodePoint(Math.min(Number(d), 0x10ffff)))
          .replace(/\\([!-/:-@[-`{-~])/g, "$1")
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u0020]+/g, "");
      const bad = /^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))/i;
      for (const m of out.matchAll(/\](?:\(\s*|:[ \t]*\n?[ \t]*)(?:<([^\n>]*)|(\S*))/g)) {
        if (bad.test(decode(m[1] ?? m[2]!))) found.push(m[0]);
      }
      for (const m of out.matchAll(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/g)) {
        if (bad.test(decode(m[1]!))) found.push(m[0]);
      }
      return found;
    }

    it("R2-S1/S2/S4. every destination is checked on its own", () => {
      for (const payload of [
        "[x](<&#106;avascript:alert(1) //\\<>)",
        "[x]: <&#106;avascript:alert(1) //\\<>\n\n[x]",
        "[x]" + "(<&#106;avascript:alert(1) //]".repeat(5) + "(<&#106;avascript:alert(1) //>" + ">>>>>)",
        "a]([x](javascript&colon;alert(1))",
        "[a\\]b]: javascript&colon;alert(1)\n\n[a\\]b]",
        "![i](<\tjava\\script:alert(1)>)",
        `[x](<${" ".repeat(300)}javascript:alert(1)>)`
      ]) {
        const out = md(payload);
        expect(scriptDestinations(out), `${payload} -> ${out}`).toEqual([]);
        expect(md(out), payload).toBe(out);
      }
      expect(md("[x](<&#106;avascript:alert(1) //\\<>)")).toBe("[x](#blocked &#106;avascript:alert(1) //\\<>)");
    });

    it("R2-S2. the round limit fails closed", () => {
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

    it("R2-S3/S6. Basic runs last, whole URL-safe values, prose kept", () => {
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
      expect(sanitizeAgentOutput("Authorization: Basic YWQ6bWk_Pn5-_w end")).toBe("Authorization: Basic [REDACTED] end");
      expect(sanitizeAgentOutput("Authorization: Basic dXNlcjpwYXNz== next")).toBe("Authorization: Basic [REDACTED] next");
      for (const prose of [
        "Authorization: Basic auth is required",
        'Authorization: Basic realm="x"',
        "Authorization: Basic credentials",
        "Basic dXNlcjpwYXNz"
      ]) {
        expect(sanitizeAgentOutput(prose)).toBe(prose);
      }
    });

    it("R2-S8. a trailing bare `<` is escaped (cannot join the next output)", () => {
      const first = sanitizeAgentOutput("a <") as string;
      expect(first).toBe("a &lt;");
      expect(sanitizeAgentOutput("x <b>", { maxOutputChars: 3 })).not.toMatch(/<$/);
      expect(liveAnywhere(first + "img src=x onerror=alert(1)>")).toEqual([]);
      expect(sanitizeAgentOutput("a < b")).toBe("a < b");
      // Truncation neither ends on `<` nor cuts an `&lt;` in half.
      expect(sanitizeAgentOutput("a <", { maxTotalChars: 5 })).toBe("a ");
      expect(sanitizeAgentOutput("< x<button", { maxTotalChars: 5 })).not.toMatch(/[<&]$/);
    });

    it("R2-N1. destinations after CRLF/CR line breaks and block-quote markers are checked", () => {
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

    it("R2-N2. a scheme padded past the destination cap is blocked", () => {
      for (const pad of [" ", "\t"]) {
        for (const n of [255, 256, 257, 400]) {
          const out = sanitizeAgentOutput(`[x](<${pad.repeat(n)}javascript:alert(1) \\<>)`);
          expect(out, `${JSON.stringify(pad)} x ${n}`).toContain("#blocked ");
        }
      }
    });

    it("R2-N3. escaping a trailing `<` never exceeds maxOutputChars", () => {
      expect(sanitizeAgentOutput("a <", { maxOutputChars: 3 })).toBe("a ");
      expect(sanitizeAgentOutput("a <", { maxOutputChars: 6 })).toBe("a &lt;");
      for (const [text, max] of [["a<<", 3], ["xx<<<yyyy", 5], ["<<<<", 4], ["a <<<<", 30]] as const) {
        const out = sanitizeAgentOutput(text, { maxOutputChars: max }) as string;
        expect(out.length, text).toBeLessThanOrEqual(max);
        expect(out, text).not.toMatch(/<$/);
        expect(liveAnywhere(`${out}img src=x onerror=alert(1)>`), text).toEqual([]);
        for (let total = 3; total < 24; total += 1) {
          expect(String(sanitizeAgentOutput(text, { maxTotalChars: total })), `${text} total ${total}`).not.toMatch(/<$/);
        }
      }
    });

    it("R2-M. new destination checks stay linear", () => {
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

    it("R2-F. seeded Markdown fuzz: no script destination, idempotent", () => {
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
      const js = ["javascript:alert(1)", "&#106;avascript:alert(1)", "javascript&colon;a", "javascript\\:a", "&#x6a;avascript&#58;a", "JAVA\tSCRIPT:a", "data:text/html,x"];
      const parts = ["[x]", "[x](", "](", "]: ", "<", ">", ")", "(", " ", "\n", "\\<", "\\>", "\\(", "\\)", "\\]", "//", '"t"', "> ", "- ", "`", "<b>", '<b onx="">', "&lt;", "<!-- -->", "a", "\t", "![i](", "sk-abcdefghijklmnopqrstu"];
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

});
