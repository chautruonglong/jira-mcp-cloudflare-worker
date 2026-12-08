import { z } from "zod";
import { base64, fromBase64, issuePath } from "../jira/client.js";
import { contentResult, defineTool, issueKey, type ContentBlock, type ToolContext } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const MB = 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TEXT_TYPE_RE = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|x-sh|sql|csv|x-ndjson)|.*\+(json|xml)$)/;
const TEXT_EXT_RE = /\.(txt|log|md|csv|tsv|json|ya?ml|xml|html?|css|js|ts|tsx|jsx|py|cs|java|go|rb|php|sql|sh|ps1|ini|conf|cfg|env|toml|diff|patch)$/i;

const EXT_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", txt: "text/plain", log: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  xml: "application/xml", html: "text/html", zip: "application/zip", yaml: "application/yaml", yml: "application/yaml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function guessContentType(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TYPES[ext] ?? "application/octet-stream";
}

interface AttachmentMeta {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  created?: string;
  author?: { displayName?: string };
  content?: string;
}

const simplifyMeta = (a: AttachmentMeta) => ({
  id: String(a.id),
  filename: a.filename,
  mimeType: a.mimeType,
  size: a.size,
  created: a.created,
  author: a.author?.displayName,
  url: a.content,
});

async function listAttachments(ctx: ToolContext, key: string): Promise<AttachmentMeta[]> {
  const issue = await ctx.jira.get<{ fields?: { attachment?: AttachmentMeta[] } }>(issuePath(key), { fields: "attachment" });
  return issue.fields?.attachment ?? [];
}

async function downloadBlock(ctx: ToolContext, meta: AttachmentMeta, maxBytes: number, thumbnail = false): Promise<ContentBlock> {
  const path = thumbnail ? `/rest/api/3/attachment/thumbnail/${meta.id}` : `/rest/api/3/attachment/content/${meta.id}`;
  const { bytes, contentType } = await ctx.jira.requestBinary(path, { redirect: false }, maxBytes);
  const mime = (thumbnail ? contentType : meta.mimeType || contentType).split(";")[0]!.trim().toLowerCase();
  if (IMAGE_TYPES.has(mime)) return { type: "image", data: base64(bytes), mimeType: mime };
  if (TEXT_TYPE_RE.test(mime) || TEXT_EXT_RE.test(meta.filename)) {
    let text = new TextDecoder().decode(bytes);
    if (text.length > 200_000) text = text.slice(0, 200_000) + "\n… [truncated]";
    return { type: "text", text };
  }
  return {
    type: "resource",
    resource: { uri: meta.content ?? `${ctx.baseUrl}/rest/api/3/attachment/content/${meta.id}`, mimeType: mime, blob: base64(bytes) },
  };
}

export const attachmentTools = [
  defineTool({
    name: "jira_list_attachments",
    title: "List attachments",
    description: "List files attached to an issue (id, name, type, size, author, date).",
    toolset: "attachments",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => (await listAttachments(ctx, args.issue_key)).map(simplifyMeta),
  }),

  defineTool({
    name: "jira_get_attachment",
    title: "Get attachment",
    description:
      "Download one attachment by ID. Images come back as images you can see, text files (logs, JSON, CSV, code...) as text, " +
      "anything else (PDF, zip, Office) as an embedded binary resource.",
    toolset: "attachments",
    access: "read",
    input: z.object({
      attachment_id: z.string().regex(/^\d+$/),
      max_mb: z.number().min(0.1).max(10).default(5).describe("Refuse files larger than this many MB"),
    }),
    handler: async (args, ctx) => {
      const meta = await ctx.jira.get<AttachmentMeta>(`/rest/api/3/attachment/${args.attachment_id}`);
      const block = await downloadBlock(ctx, meta, args.max_mb * MB);
      return contentResult([{ type: "text", text: JSON.stringify(simplifyMeta(meta)) }, block]);
    },
  }),

  defineTool({
    name: "jira_get_issue_images",
    title: "Get issue images",
    description: "Return the image attachments of an issue (screenshots, diagrams) as images, newest first.",
    toolset: "attachments",
    access: "read",
    input: z.object({
      issue_key: issueKey,
      max_images: z.number().int().min(1).max(10).default(5),
      thumbnails: z.boolean().default(false).describe("Fetch Jira's small thumbnails instead of full images"),
      max_mb_per_image: z.number().min(0.1).max(10).default(4),
    }),
    handler: async (args, ctx) => {
      const images = (await listAttachments(ctx, args.issue_key))
        .filter((a) => a.mimeType?.startsWith("image/"))
        .sort((a, b) => String(b.created).localeCompare(String(a.created)));
      if (!images.length) return `No image attachments on ${args.issue_key}.`;
      const blocks: ContentBlock[] = [];
      const skipped: string[] = [];
      for (const img of images.slice(0, args.max_images)) {
        try {
          const block = await downloadBlock(ctx, img, args.max_mb_per_image * MB, args.thumbnails);
          if (block.type !== "image") {
            skipped.push(`${img.filename} (unsupported image type ${img.mimeType})`);
            continue;
          }
          blocks.push({ type: "text", text: `${img.filename} (attachment ${img.id}, ${img.created ?? ""})` }, block);
        } catch (e) {
          skipped.push(`${img.filename}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const more = images.length > args.max_images ? `${images.length - args.max_images} more image(s) not shown. ` : "";
      const notes = more + (skipped.length ? `Skipped: ${skipped.join("; ")}` : "");
      if (notes) blocks.push({ type: "text", text: notes.trim() });
      return contentResult(blocks);
    },
  }),

  defineTool({
    name: "jira_add_attachment",
    title: "Add attachment",
    description: "Attach a file to an issue. Give the content as plain text (content_text) or base64 (content_base64).",
    toolset: "attachments",
    access: "write",
    input: z
      .object({
        issue_key: issueKey,
        filename: z.string().trim().min(1).max(255),
        content_text: z.string().optional(),
        content_base64: z.string().optional(),
        content_type: z.string().optional().describe("MIME type; guessed from the filename if omitted"),
      })
      .refine((a) => (a.content_text === undefined) !== (a.content_base64 === undefined), "Give exactly one of content_text or content_base64"),
    handler: async (args, ctx) => {
      const bytes = args.content_text !== undefined ? new TextEncoder().encode(args.content_text) : fromBase64(args.content_base64!);
      if (bytes.byteLength > 20 * MB) throw new Error("File is larger than 20 MB");
      const created = await ctx.jira.upload<AttachmentMeta[]>(issuePath(args.issue_key, "/attachments"), [
        { filename: args.filename, contentType: args.content_type ?? guessContentType(args.filename), bytes },
      ]);
      return (created ?? []).map(simplifyMeta);
    },
  }),

  defineTool({
    name: "jira_delete_attachment",
    title: "Delete attachment",
    description: "Delete an attachment by ID. This cannot be undone.",
    toolset: "attachments",
    access: "write",
    annotations: { destructiveHint: true },
    input: z.object({ attachment_id: z.string().regex(/^\d+$/) }),
    handler: async (args, ctx) => {
      await ctx.jira.delete(`/rest/api/3/attachment/${args.attachment_id}`);
      return { ok: true, deleted: args.attachment_id };
    },
  }),
];
