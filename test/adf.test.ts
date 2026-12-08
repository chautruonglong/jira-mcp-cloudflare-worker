import { describe, expect, it } from "vitest";
import { adfToMarkdown, markdownToAdf, toAdf } from "../src/jira/adf.js";

describe("markdownToAdf", () => {
  it("builds paragraphs with hard breaks and inline marks", () => {
    const doc = markdownToAdf("Hello **bold** and *em* with `code`\nsecond line\n\n[link](https://x.io) ~~gone~~");
    expect(doc).toEqual({
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hello " },
            { type: "text", text: "bold", marks: [{ type: "strong" }] },
            { type: "text", text: " and " },
            { type: "text", text: "em", marks: [{ type: "em" }] },
            { type: "text", text: " with " },
            { type: "text", text: "code", marks: [{ type: "code" }] },
            { type: "hardBreak" },
            { type: "text", text: "second line" },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "link", marks: [{ type: "link", attrs: { href: "https://x.io" } }] },
            { type: "text", text: " " },
            { type: "text", text: "gone", marks: [{ type: "strike" }] },
          ],
        },
      ],
    });
  });

  it("handles headings, code blocks, quotes, rules and nested lists", () => {
    const md = ["# Title", "", "```ts", "const a = 1;", "```", "> quoted", "---", "- one", "  - nested", "- two", "1. first", "2. second"].join("\n");
    const types = markdownToAdf(md).content.map((n) => n.type);
    expect(types).toEqual(["heading", "codeBlock", "blockquote", "rule", "bulletList", "orderedList"]);
    const list = markdownToAdf("- one\n  - nested\n- two").content[0]!;
    expect(list.content).toHaveLength(2);
    expect(list.content![0]!.content![1]!.type).toBe("bulletList");
  });

  it("links bare URLs and leaves snake_case alone", () => {
    const [p] = markdownToAdf("see https://example.com/a_b. my_var_name").content;
    expect(p!.content![1]).toEqual({ type: "text", text: "https://example.com/a_b", marks: [{ type: "link", attrs: { href: "https://example.com/a_b" } }] });
    expect(p!.content![2]).toEqual({ type: "text", text: ". my_var_name" });
  });

  it("builds tables", () => {
    const [t] = markdownToAdf("| a | b |\n|---|---|\n| 1 | 2 |").content;
    expect(t!.type).toBe("table");
    expect(t!.content![0]!.content![0]!.type).toBe("tableHeader");
    expect(t!.content![1]!.content![1]!.type).toBe("tableCell");
  });

  it("passes ADF through and rejects other objects", () => {
    const doc = { type: "doc", version: 1, content: [] } as const;
    expect(toAdf(doc as never)).toEqual(doc);
    expect(() => toAdf({ type: "paragraph" })).toThrow();
  });
});

describe("adfToMarkdown", () => {
  it("round-trips common Markdown", () => {
    const md = [
      "# Title",
      "",
      "Hello **bold** and *em* with `code` and [link](https://x.io)",
      "",
      "- one",
      "  - nested",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "```ts",
      "const a = 1;",
      "```",
      "",
      "> quoted",
    ].join("\n");
    expect(adfToMarkdown(markdownToAdf(md))).toBe(md);
  });

  it("renders Jira-specific nodes", () => {
    const doc = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "mention", attrs: { id: "1", text: "@Long" } },
            { type: "text", text: " " },
            { type: "status", attrs: { text: "DONE" } },
            { type: "text", text: " " },
            { type: "date", attrs: { timestamp: "1767225600000" } },
          ],
        },
        { type: "panel", attrs: { panelType: "warning" }, content: [{ type: "paragraph", content: [{ type: "text", text: "careful" }] }] },
        { type: "mediaSingle", content: [{ type: "media", attrs: { id: "abc", alt: "shot.png" } }] },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { state: "DONE" }, content: [{ type: "text", text: "a" }] },
            { type: "taskItem", attrs: { state: "TODO" }, content: [{ type: "text", text: "b" }] },
          ],
        },
      ],
    };
    expect(adfToMarkdown(doc)).toBe("@Long [DONE] 2026-01-01\n\n> **WARNING:** careful\n\n[attachment: shot.png]\n\n- [x] a\n- [ ] b");
  });

  it("tolerates null and plain strings", () => {
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown("plain")).toBe("plain");
  });
});
