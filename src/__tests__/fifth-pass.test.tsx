import { describe, expect, it } from "vitest";
import { sanitizeAgentOutput } from "../index";

// What a Markdown renderer hands to the HTML parser: block-quote markers removed.
const unquote = (md: string): string => md.replace(/(^|\r\n|\r|\n)[ \t]*(?:-[ \t]+)?(?:>[ \t]?)+/g, "$1");
const live = (html: string): string[] => {
  const doc = new DOMParser().parseFromString(`<body>${html}`, "text/html");
  return Array.from(doc.querySelectorAll("*")).flatMap((el) =>
    Array.from(el.attributes)
      .filter((a) => /^on/i.test(a.name) || /^\s*javascript:/i.test(a.value))
      .map((a) => `${el.localName}.${a.name}`)
  );
};

describe("1.7.2: block-quote markers inside HTML tags", () => {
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
    expect(sanitizeAgentOutput('<a\n  href="/x"\n  title="y"\n>link</a>')).toBe('<a\n  href="/x"\n  title="y">link</a>');
    expect(sanitizeAgentOutput('<br /\n>')).toBe("<br />");
    expect(sanitizeAgentOutput('<a href="/x" >link</a>\n> quote')).toBe('<a href="/x" >link</a>\n> quote');
  });
  it("stays linear", () => {
    const started = performance.now();
    sanitizeAgentOutput(`<a${"\n".repeat(200_000)}x>`.repeat(2), { maxOutputChars: 0 });
    sanitizeAgentOutput("<a\n>".repeat(50_000), { maxOutputChars: 0 });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
