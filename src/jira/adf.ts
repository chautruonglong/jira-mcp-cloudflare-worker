/**
 * Conversion between Markdown and Atlassian Document Format (ADF), the rich-text format that
 * Jira REST API v3 uses for descriptions, comments, worklog comments and textarea custom fields.
 * https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
 */

export interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface AdfNode {
  type: string;
  version?: number;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  text?: string;
  marks?: AdfMark[];
}

export interface AdfDoc extends AdfNode {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

export function isAdfDoc(value: unknown): value is AdfDoc {
  return !!value && typeof value === "object" && (value as AdfNode).type === "doc" && Array.isArray((value as AdfNode).content);
}

/** Accept Markdown text or a ready-made ADF document. */
export function toAdf(input: string | AdfNode): AdfDoc {
  if (typeof input === "string") return markdownToAdf(input);
  if (isAdfDoc(input)) return { ...input, version: 1 };
  throw new Error('Rich text must be a Markdown string or an ADF document ({"type":"doc","version":1,"content":[...]})');
}

/* ------------------------------------------------------------------ */
/* Markdown -> ADF                                                     */
/* ------------------------------------------------------------------ */

const FENCE_RE = /^\s*```\s*([\w+#.-]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

export function markdownToAdf(markdown: string): AdfDoc {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  return { type: "doc", version: 1, content: parseBlocks(lines) };
}

function parseBlocks(lines: string[]): AdfNode[] {
  const blocks: AdfNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? "")) code.push(lines[i++] ?? "");
      i++;
      const text = code.join("\n");
      blocks.push({
        type: "codeBlock",
        ...(fence[1] ? { attrs: { language: fence[1] } } : {}),
        content: text ? [{ type: "text", text }] : [],
      });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: "heading", attrs: { level: heading[1]!.length }, content: parseInline(heading[2] ?? "") });
      i++;
      continue;
    }

    if (RULE_RE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? "")) inner.push(QUOTE_RE.exec(lines[i++] ?? "")![1] ?? "");
      blocks.push({ type: "blockquote", content: parseBlocks(inner).filter((b) => b.type !== "heading" && b.type !== "rule") });
      continue;
    }

    if (LIST_RE.test(line)) {
      const [list, next] = parseList(lines, i);
      blocks.push(list);
      i = next;
      continue;
    }

    if (TABLE_ROW_RE.test(line) && TABLE_SEP_RE.test(lines[i + 1] ?? "")) {
      const rows: string[] = [line];
      i += 2;
      while (i < lines.length && TABLE_ROW_RE.test(lines[i] ?? "")) rows.push(lines[i++] ?? "");
      blocks.push(buildTable(rows));
      continue;
    }

    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (!l.trim() || FENCE_RE.test(l) || HEADING_RE.test(l) || RULE_RE.test(l) || QUOTE_RE.test(l) || LIST_RE.test(l)) break;
      para.push(l.trim());
      i++;
    }
    blocks.push(paragraph(para));
  }
  return blocks;
}

function paragraph(lines: string[]): AdfNode {
  const content: AdfNode[] = [];
  lines.forEach((l, idx) => {
    if (idx > 0) content.push({ type: "hardBreak" });
    content.push(...parseInline(l));
  });
  return { type: "paragraph", content };
}

function parseList(lines: string[], start: number): [AdfNode, number] {
  const first = LIST_RE.exec(lines[start] ?? "")!;
  const baseIndent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const items: AdfNode[] = [];
  let i = start;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const m = LIST_RE.exec(line);
    if (!m) {
      if (!line.trim()) {
        const next = LIST_RE.exec(lines[i + 1] ?? "");
        if (next && next[1]!.length >= baseIndent && /\d/.test(next[2]!) === ordered) {
          i++;
          continue;
        }
        break;
      }
      const indent = /^\s*/.exec(line)![0].length;
      const last = items[items.length - 1];
      if (indent > baseIndent && last) {
        const para = last.content?.find((c) => c.type === "paragraph");
        if (para) para.content!.push({ type: "hardBreak" }, ...parseInline(line.trim()));
        i++;
        continue;
      }
      break;
    }
    const indent = m[1]!.length;
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      const last = items[items.length - 1];
      if (!last) break;
      const [sub, next] = parseList(lines, i);
      last.content!.push(sub);
      i = next;
      continue;
    }
    if (/\d/.test(m[2]!) !== ordered) break;
    items.push({ type: "listItem", content: [{ type: "paragraph", content: parseInline(m[3] ?? "") }] });
    i++;
  }

  const node: AdfNode = ordered
    ? { type: "orderedList", attrs: { order: Number.parseInt(first[2]!, 10) || 1 }, content: items }
    : { type: "bulletList", content: items };
  return [node, i];
}

function buildTable(rows: string[]): AdfNode {
  const cells = (row: string) =>
    row
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
  return {
    type: "table",
    attrs: { isNumberColumnEnabled: false, layout: "default" },
    content: rows.map((row, r) => ({
      type: "tableRow",
      content: cells(row).map((c) => ({
        type: r === 0 ? "tableHeader" : "tableCell",
        attrs: {},
        content: [{ type: "paragraph", content: parseInline(c) }],
      })),
    })),
  };
}

interface InlineRule {
  re: RegExp;
  build: (m: RegExpExecArray, marks: AdfMark[]) => AdfNode[];
}

const withMark = (marks: AdfMark[], mark: AdfMark) => [...marks.filter((m) => m.type !== mark.type), mark];

const INLINE_RULES: InlineRule[] = [
  { re: /`([^`]+)`/, build: (m, marks) => [textNode(m[1]!, [...marks.filter((x) => x.type === "link"), { type: "code" }])] },
  {
    re: /\[([^\]]+)\]\((\S+?)\)/,
    build: (m, marks) => parseInline(m[1]!, withMark(marks, { type: "link", attrs: { href: m[2]! } })),
  },
  { re: /\*\*(.+?)\*\*/, build: (m, marks) => parseInline(m[1]!, withMark(marks, { type: "strong" })) },
  { re: /__(.+?)__/, build: (m, marks) => parseInline(m[1]!, withMark(marks, { type: "strong" })) },
  { re: /~~(.+?)~~/, build: (m, marks) => parseInline(m[1]!, withMark(marks, { type: "strike" })) },
  { re: /(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/, build: (m, marks) => parseInline(m[1]!, withMark(marks, { type: "em" })) },
  { re: /(?<![\w_])_(?![\s_])(.+?)(?<![\s_])_(?![\w_])/, build: (m, marks) => parseInline(m[1]!, withMark(marks, { type: "em" })) },
  {
    re: /https?:\/\/[^\s<>()\]]+[^\s<>()\].,;:!?'"]/,
    build: (m, marks) =>
      marks.some((x) => x.type === "link") ? [textNode(m[0], marks)] : [textNode(m[0], withMark(marks, { type: "link", attrs: { href: m[0] } }))],
  },
];

export function parseInline(text: string, marks: AdfMark[] = []): AdfNode[] {
  const out: AdfNode[] = [];
  let rest = text;
  while (rest) {
    let best: { m: RegExpExecArray; rule: InlineRule } | undefined;
    for (const rule of INLINE_RULES) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, rule };
    }
    if (!best) {
      out.push(textNode(rest, marks));
      break;
    }
    if (best.m.index > 0) out.push(textNode(rest.slice(0, best.m.index), marks));
    out.push(...best.rule.build(best.m, marks));
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  return out.filter((n) => n.type !== "text" || n.text);
}

function textNode(text: string, marks: AdfMark[]): AdfNode {
  return marks.length ? { type: "text", text, marks: marks.map((m) => ({ ...m })) } : { type: "text", text };
}

/* ------------------------------------------------------------------ */
/* ADF -> Markdown                                                     */
/* ------------------------------------------------------------------ */

export function adfToMarkdown(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return String(value);
  const node = value as AdfNode;
  const md = node.type === "doc" ? renderBlocks(node.content ?? []) : renderBlock(node);
  return md.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function renderBlocks(nodes: AdfNode[]): string {
  return nodes.map(renderBlock).join("");
}

function renderBlock(node: AdfNode): string {
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case "paragraph":
      return renderInline(node.content ?? []) + "\n\n";
    case "heading":
      return "#".repeat(Number(attrs.level) || 1) + " " + renderInline(node.content ?? []) + "\n\n";
    case "bulletList":
    case "orderedList":
    case "taskList":
    case "decisionList":
      return renderList(node) + "\n";
    case "codeBlock": {
      const text = (node.content ?? []).map((c) => c.text ?? "").join("");
      return "```" + (attrs.language ? String(attrs.language) : "") + "\n" + text + "\n```\n\n";
    }
    case "blockquote":
      return prefixLines(renderBlocks(node.content ?? []).trim(), "> ") + "\n\n";
    case "panel": {
      const label = String(attrs.panelType ?? "info").toUpperCase();
      return prefixLines(`**${label}:** ` + renderBlocks(node.content ?? []).trim(), "> ") + "\n\n";
    }
    case "rule":
      return "---\n\n";
    case "table":
      return renderTable(node) + "\n";
    case "expand":
    case "nestedExpand":
      return (attrs.title ? `**${String(attrs.title)}**\n\n` : "") + renderBlocks(node.content ?? []);
    case "mediaSingle":
    case "mediaGroup":
      return (node.content ?? []).map(renderMedia).join("\n") + "\n\n";
    case "media":
      return renderMedia(node) + "\n\n";
    case "blockCard":
    case "embedCard":
      return String(attrs.url ?? "") + "\n\n";
    default:
      if (node.content?.some((c) => isBlockType(c.type))) return renderBlocks(node.content);
      return node.content ? renderInline(node.content) + "\n\n" : renderInline([node]);
  }
}

const BLOCK_TYPES = new Set([
  "paragraph", "heading", "bulletList", "orderedList", "taskList", "decisionList", "codeBlock", "blockquote",
  "panel", "rule", "table", "expand", "nestedExpand", "mediaSingle", "mediaGroup", "blockCard", "embedCard",
]);
const isBlockType = (t: string) => BLOCK_TYPES.has(t);

function renderMedia(node: AdfNode): string {
  const a = node.attrs ?? {};
  return `[attachment: ${String(a.alt ?? a.filename ?? a.id ?? "file")}]`;
}

function renderList(list: AdfNode): string {
  let n = Number(list.attrs?.order) || 1;
  return (list.content ?? [])
    .map((item) => {
      let marker = "- ";
      if (list.type === "orderedList") marker = `${n++}. `;
      else if (item.type === "taskItem") marker = item.attrs?.state === "DONE" ? "- [x] " : "- [ ] ";
      const body =
        item.type === "taskItem" || item.type === "decisionItem"
          ? renderInline(item.content ?? [])
          : renderBlocks(item.content ?? []).replace(/\n{2,}/g, "\n").trim();
      const [firstLine = "", ...restLines] = body.split("\n");
      const indent = " ".repeat(marker.length);
      return marker + firstLine + restLines.map((l) => "\n" + (l ? indent + l : l)).join("");
    })
    .join("\n") + "\n";
}

function renderTable(table: AdfNode): string {
  const rows = (table.content ?? []).map((row) =>
    (row.content ?? []).map((cell) => renderBlocks(cell.content ?? []).trim().replace(/\n+/g, " ").replace(/\|/g, "\\|")),
  );
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const line = (cells: string[]) => "| " + Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ") + " |";
  const [head = [], ...body] = rows;
  return [line(head), "| " + Array.from({ length: width }, () => "---").join(" | ") + " |", ...body.map(line)].join("\n") + "\n";
}

function renderInline(nodes: AdfNode[]): string {
  return nodes.map(renderInlineNode).join("");
}

function renderInlineNode(node: AdfNode): string {
  const a = node.attrs ?? {};
  switch (node.type) {
    case "text":
      return applyMarks(node.text ?? "", node.marks ?? []);
    case "hardBreak":
      return "\n";
    case "mention":
      return String(a.text ?? `@${String(a.id ?? "user")}`);
    case "emoji":
      return String(a.text ?? a.shortName ?? "");
    case "inlineCard":
      return String(a.url ?? "");
    case "status":
      return `[${String(a.text ?? "")}]`;
    case "date": {
      const ts = Number(a.timestamp);
      return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : "";
    }
    case "mediaInline":
      return renderMedia(node);
    case "placeholder":
      return "";
    default:
      return node.content ? renderInline(node.content) : node.text ?? "";
  }
}

function applyMarks(text: string, marks: AdfMark[]): string {
  if (!text) return "";
  let out = text;
  const has = (t: string) => marks.some((m) => m.type === t);
  if (has("code")) out = "`" + out + "`";
  else {
    if (has("strike")) out = `~~${out}~~`;
    if (has("em")) out = `*${out}*`;
    if (has("strong")) out = `**${out}**`;
  }
  const link = marks.find((m) => m.type === "link");
  if (link?.attrs?.href) {
    const href = String(link.attrs.href);
    out = out === href ? href : `[${out}](${href})`;
  }
  return out;
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((l) => (l ? prefix + l : prefix.trimEnd()))
    .join("\n");
}
