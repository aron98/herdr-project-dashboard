import { describe, expect, test } from "bun:test";
import {
  type Block,
  inlineText,
  MAX_DEPTH,
  MAX_SOURCE,
  markdownWork,
  parseInline,
  parseMarkdown,
  safeHref,
} from "./markdown.ts";

describe("blocks", () => {
  test("a ticket body: heading, paragraph and a task list", () => {
    const blocks = parseMarkdown(
      "## Description\n\nShow the pulse\nin the drawer.\n\n## Acceptance criteria\n\n- [ ] It works\n- [x] It is fast\n",
    );
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "heading", "list"]);
    expect(blocks[0]).toMatchObject({
      level: 2,
      children: [{ type: "text", text: "Description" }],
    });
    expect(blocks[1]).toMatchObject({ children: [{ text: "Show the pulse\nin the drawer." }] });
    const list = blocks[3];
    if (list?.type !== "list") throw new Error("not a list");
    expect(list.ordered).toBe(false);
    expect(list.items.map((i) => i.task)).toEqual([false, true]);
    expect(list.items[0]?.blocks).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "It works" }] },
    ]);
  });

  test("ordered lists keep their start; nested lists sit in their item", () => {
    const [list] = parseMarkdown("3. three\n4. four\n   - inner\n");
    if (list?.type !== "list") throw new Error("not a list");
    expect(list).toMatchObject({ ordered: true, start: 3 });
    expect(list.items).toHaveLength(2);
    expect(list.items[1]?.blocks.map((b) => b.type)).toEqual(["paragraph", "list"]);
  });

  test("fenced code keeps its text as it is", () => {
    const [code] = parseMarkdown("```ts\nconst a = <b>1</b>;\n  indented\n```\nafter");
    expect(code).toEqual({ type: "code", lang: "ts", text: "const a = <b>1</b>;\n  indented" });
  });

  test("quotes and rules", () => {
    expect(parseMarkdown("> quoted\n> on\n\n---\n").map((b) => b.type)).toEqual(["quote", "rule"]);
  });

  test("raw HTML stays text", () => {
    const blocks = parseMarkdown('<script>alert("x")</script>\n<img src=x onerror=alert(1)>');
    expect(blocks).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "text", text: '<script>alert("x")</script>\n<img src=x onerror=alert(1)>' },
        ],
      },
    ]);
  });
});

describe("inline", () => {
  test("code, strong, emphasis and strike-through", () => {
    expect(parseInline("a `b*c*` **d** *e* _f_ ~~g~~")).toEqual([
      { type: "text", text: "a " },
      { type: "code", text: "b*c*" },
      { type: "text", text: " " },
      { type: "strong", children: [{ type: "text", text: "d" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "e" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "f" }] },
      { type: "text", text: " " },
      { type: "del", children: [{ type: "text", text: "g" }] },
    ]);
  });

  test("emphasis around strong", () => {
    expect(parseInline("*a **b** c*")).toEqual([
      {
        type: "em",
        children: [
          { type: "text", text: "a " },
          { type: "strong", children: [{ type: "text", text: "b" }] },
          { type: "text", text: " c" },
        ],
      },
    ]);
  });

  test("snake_case and lone stars are text", () => {
    expect(inlineText(parseInline("not_before and 2 * 3 * 4"))).toBe("not_before and 2 * 3 * 4");
    expect(parseInline("not_before_x")).toEqual([{ type: "text", text: "not_before_x" }]);
  });

  test("links, autolinks and escapes", () => {
    expect(
      parseInline("[the *spec*](https://example.com/spec) <https://a.example> \\*x\\*"),
    ).toEqual([
      {
        type: "link",
        href: "https://example.com/spec",
        children: [
          { type: "text", text: "the " },
          { type: "em", children: [{ type: "text", text: "spec" }] },
        ],
      },
      { type: "text", text: " " },
      {
        type: "link",
        href: "https://a.example",
        children: [{ type: "text", text: "https://a.example" }],
      },
      { type: "text", text: " *x*" },
    ]);
  });

  test("a link to an unsafe address keeps only its text", () => {
    expect(parseInline("[click](javascript:alert)")).toEqual([{ type: "text", text: "click" }]);
    expect(parseInline("[click](javascript:alert(1))")).toEqual([
      { type: "text", text: "[click](javascript:alert(1))" },
    ]);
    expect(parseInline("[x](data:text/html,hi)")).toEqual([{ type: "text", text: "x" }]);
  });
});

test("safe link addresses", () => {
  expect(safeHref("https://example.com")).toBe("https://example.com");
  expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
  expect(safeHref("/tickets/DASH-1")).toBe("/tickets/DASH-1");
  expect(safeHref("#top")).toBe("#top");
  expect(safeHref("JavaScript:alert(1)")).toBeNull();
  expect(safeHref("vbscript:x")).toBeNull();
  expect(safeHref("//evil.example")).toBeNull();
  expect(safeHref("")).toBeNull();
});

test("links are judged as the browser parses them", () => {
  const base = "https://board.example:7300";
  // Control characters, which the URL parser strips before the scheme.
  expect(safeHref("\u0001javascript:alert(1)", base)).toBeNull();
  expect(safeHref("java\tscript:alert(1)", base)).toBeNull();
  expect(safeHref("java\nscript:alert(1)", base)).toBeNull();
  expect(safeHref("\u007fjavascript:alert(1)", base)).toBeNull();
  expect(safeHref("/tickets/\u0000x", base)).toBeNull();
  // Schemes in any case.
  expect(safeHref("JaVaScRiPt:alert(1)", base)).toBeNull();
  expect(safeHref("DATA:text/html,x", base)).toBeNull();
  expect(safeHref("HTTPS://example.com", base)).toBe("HTTPS://example.com");
  expect(safeHref("MailTo:a@example.com", base)).toBe("MailTo:a@example.com");
  // Relative addresses that leave the site.
  expect(safeHref("/\\evil.example", base)).toBeNull();
  expect(safeHref("\\\\evil.example", base)).toBeNull();
  expect(safeHref("//evil.example/x", base)).toBeNull();
  // Relative addresses on the site.
  expect(safeHref("tickets/DASH-1?tab=review#x", base)).toBe("tickets/DASH-1?tab=review#x");
  expect(safeHref("?project=web", base)).toBe("?project=web");
});

test("a link with a control character in it is drawn as text", () => {
  expect(parseInline("[x](\u0001javascript:alert)")).toEqual([{ type: "text", text: "x" }]);
});

describe("bodies from agents are bounded", () => {
  /** How deep quotes and lists nest in `blocks`. */
  function depthOf(blocks: readonly Block[]): number {
    let most = 0;
    for (const b of blocks) {
      if (b.type === "quote") most = Math.max(most, 1 + depthOf(b.blocks));
      if (b.type === "list") {
        for (const item of b.items) most = Math.max(most, 1 + depthOf(item.blocks));
      }
    }
    return most;
  }

  /** Delimiters that open and close spans, nested 8 deep, and closed again. */
  const nested = "*a _b **c __d ~~e *f _g **h x h** g_ f* e~~ d__ c** b_ a* ";

  /** Code spans of every length from 1 up, longest first or last. */
  function tickRuns(length: number, longestFirst: boolean): string {
    const runs: string[] = [];
    let total = 0;
    for (let k = 1; total < length; k++) {
      runs.push(`${"`".repeat(k)}a`);
      total += k + 1;
    }
    if (longestFirst) runs.reverse();
    return `a${runs.join("")}`;
  }

  // Bodies shaped to make a parser rescan: long runs of one delimiter, which
  // used to take a second, unclosed openers, mixed runs and deep nesting.
  // Rather than time them, which a busy machine can get wrong, the parser
  // counts its steps: an 8 times longer body may take at most 10 times the
  // steps, where rescanning would take up to 64 times as many.
  test.each<[string, (length: number) => string]>([
    ["a run of stars", (n) => `a${"*".repeat(n)}`],
    ["a run of stars before a word", (n) => `${"*".repeat(n)}a`],
    ["a word between two runs of stars", (n) => `${"*".repeat(n / 2)}a${"*".repeat(n / 2)}`],
    ["a run of underscores", (n) => `a${"_".repeat(n)}`],
    ["a run of tildes", (n) => `a${"~".repeat(n)}`],
    ["a run of backticks", (n) => `a${"`".repeat(n)}`],
    ["a run of backslashes", (n) => `a${"\\".repeat(n)}`],
    ["a run of opening brackets", (n) => "[".repeat(n)],
    ["a run of closing brackets", (n) => "]".repeat(n)],
    ["opening, then closing brackets", (n) => "[".repeat(n / 2) + "]".repeat(n / 2)],
    ["a run of angle brackets", (n) => "<".repeat(n)],
    ["unclosed stars", (n) => "*a ".repeat(n / 3)],
    ["unclosed strong", (n) => "**a".repeat(n / 3)],
    ["unclosed underscores", (n) => "_a ".repeat(n / 3)],
    ["unclosed strike-throughs", (n) => "~~a ".repeat(n / 4)],
    ["unclosed brackets", (n) => "[a ".repeat(n / 3)],
    ["brackets without an address", (n) => "[a]".repeat(n / 3)],
    ["links without a closing parenthesis", (n) => "[a](".repeat(n / 4)],
    ["links with an unclosed title", (n) => '[a](x "'.repeat(n / 7)],
    ["unclosed autolinks", (n) => "<http://a".repeat(n / 9)],
    ["unclosed backticks", (n) => "``a ` ".repeat(n / 6)],
    ["code spans, shortest first", (n) => tickRuns(n, false)],
    ["code spans, longest first", (n) => tickRuns(n, true)],
    ["escaped backticks", (n) => "\\``".repeat(n / 3)],
    ["escaped stars", (n) => "\\**".repeat(n / 3)],
    ["alternating stars and underscores", (n) => "*_".repeat(n / 2)],
    ["runs of stars and underscores", (n) => "***___".repeat(n / 6)],
    ["every delimiter in turn", (n) => "*_~`[]\\".repeat(n / 7)],
    ["spans nested 8 deep", (n) => nested.repeat(n / nested.length)],
    ["one long word", (n) => "a".repeat(n)],
    ["a heading padded with spaces", (n) => `# a${" ".repeat(n)}b`],
    ["a heading of hashes", (n) => `# ${"#".repeat(n)} x`],
    ["a line that is almost a rule", (n) => `${"- ".repeat(n / 2)}x`],
    ["many short lines", (n) => "*a\n".repeat(n / 3)],
  ])("%s parses in linear time", (_name, body) => {
    const short = markdownWork(body(10_000));
    const long = markdownWork(body(80_000));
    expect(short).toBeGreaterThan(0);
    expect(long / short).toBeLessThanOrEqual(10);
  });

  test("a run of stars as long as the limit parses at once", () => {
    // A rescanning parser takes about a second on this; a linear one a few milliseconds.
    const body = `${"*".repeat(MAX_SOURCE - 10)}a`;
    expect(markdownWork(body)).toBeLessThan(10 * MAX_SOURCE);
    expect(inlineText(parseInline(body)).endsWith("a")).toBe(true);
  });

  test("a code span closes only at a run of as many backticks", () => {
    expect(parseInline("`a``b`")).toEqual([{ type: "code", text: "a``b" }]);
    expect(parseInline("``a`b``")).toEqual([{ type: "code", text: "a`b" }]);
    expect(parseInline("``a```")).toEqual([{ type: "text", text: "``a```" }]);
  });

  test("headings and rules are read as before", () => {
    expect(parseMarkdown("## Title ##")).toEqual([
      { type: "heading", level: 2, children: [{ type: "text", text: "Title" }] },
    ]);
    expect(parseMarkdown("   # a #b #")).toEqual([
      { type: "heading", level: 1, children: [{ type: "text", text: "a #b" }] },
    ]);
    expect(parseMarkdown("#")).toEqual([{ type: "heading", level: 1, children: [] }]);
    expect(parseMarkdown("#no")[0]?.type).toBe("paragraph");
    expect(parseMarkdown("####### seven")[0]?.type).toBe("paragraph");
    expect(parseMarkdown("* * *")).toEqual([{ type: "rule" }]);
    expect(parseMarkdown(" ___ ")).toEqual([{ type: "rule" }]);
    expect(parseMarkdown("--")[0]?.type).not.toBe("rule");
    expect(parseMarkdown("- - x")[0]?.type).toBe("list");
  });

  test("deeply nested quotes don't overflow the stack", () => {
    const blocks = parseMarkdown(`${">".repeat(50_000)} deep`);
    expect(depthOf(blocks)).toBe(MAX_DEPTH);
    // The innermost quote shows the rest as text.
    let inner: readonly Block[] = blocks;
    while (inner[0]?.type === "quote") inner = inner[0].blocks;
    expect(inner).toEqual([{ type: "plain", text: `${">".repeat(50_000 - MAX_DEPTH)} deep` }]);
  });

  test("deeply nested lists don't overflow the stack", () => {
    const blocks = parseMarkdown(`${"- ".repeat(40_000)}x`);
    expect(depthOf(blocks)).toBe(MAX_DEPTH);
  });

  test("deeply nested spans stop nesting and keep their text", () => {
    const text = `${"*_".repeat(5_000)}x${"_*".repeat(5_000)}`;
    const nodes = parseInline(text);
    let depth = 0;
    let node = nodes[0];
    while (node !== undefined && "children" in node) {
      depth++;
      node = node.children[0];
    }
    expect(depth).toBeLessThanOrEqual(MAX_DEPTH);
    expect(inlineText(nodes).replace(/[*_]/g, "")).toBe("x");
  });

  test("a body longer than the limit shows the rest as plain text", () => {
    const line = "**bold** text\n";
    const body = line.repeat(Math.ceil((MAX_SOURCE * 2) / line.length));
    const blocks = parseMarkdown(body);
    // Cut at the last line break before the limit; the rest is as it was written.
    const cut = body.lastIndexOf("\n", MAX_SOURCE);
    // Its line breaks are kept.
    const rest = body.slice(cut).trim();
    expect(rest).toContain("\n");
    expect(blocks.at(-1)).toEqual({ type: "plain", text: rest });
    // Before it, the body is markdown.
    const first = blocks[0];
    expect(first?.type === "paragraph" && first.children[0]?.type).toBe("strong");
  });
});
