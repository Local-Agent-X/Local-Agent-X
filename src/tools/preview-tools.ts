import { existsSync } from "node:fs";
import type { ToolDefinition, ToolResult } from "../types.js";
import { resolveAgentPath as resolvePath, sessionIdOf } from "../workspace/paths.js";
import { workspaceRoot } from "../config.js";
import { evaluateFileAccess, loadFileAccessMode } from "../security/layer/index.js";
import { docKind, extractDocumentStructure, renderThumbnail } from "./shared/office-preview.js";
import { wrapExternalContent } from "../sanitize.js";

/** The thumbnail lands beside the file, a write the dispatch gate cannot see
 *  (only `file_path` is declared, as a read), so it is judged here by the same
 *  decision the write tools get: the file-access mode over the workspace. */
function thumbnailWriteAllowed(out: string): { allowed: boolean; reason: string } {
  return evaluateFileAccess(workspaceRoot(), loadFileAccessMode(), () => false, "write", out);
}

const previewDocument: ToolDefinition = {
  name: "preview_document",
  description:
    "Self-check a generated document/deck/sheet/PDF before handing it off. Re-opens the file, reports " +
    "its structure (pages/slides/rows + a text preview), flags problems (empty output, leaked markup), and " +
    "renders a page-1 PNG thumbnail you can then view_image to confirm it looks right. PDFs always render a " +
    "thumbnail; Word/Excel/PowerPoint render one when LibreOffice is installed (otherwise the structural " +
    "check still runs). Use after creating a file to verify it actually came out as intended.",
  parameters: {
    type: "object",
    required: ["file_path"],
    properties: {
      file_path: { type: "string", description: "Path to the generated .docx / .pdf / .xlsx / .pptx file" },
      thumbnail: { type: "boolean", description: "Render a page-1 PNG thumbnail (default true)" },
    },
  },
  async execute(args): Promise<ToolResult> {
    try {
      const fp = resolvePath(String(args.file_path), sessionIdOf(args));
      if (!existsSync(fp)) return { content: `File not found: ${fp}`, isError: true };
      const kind = docKind(fp);
      if (kind === "unknown") return { content: `Unsupported file type for preview: ${fp}`, isError: true };

      const report = await extractDocumentStructure(fp, kind);
      const lines = [`${kind.toUpperCase()} — ${report.summary}`];
      lines.push(report.flags.length ? `⚠ ${report.flags.join("; ")}` : "✓ no structural problems detected");

      let thumbnail: string | undefined;
      if (args.thumbnail !== false) {
        const out = fp.replace(/\.[^.]+$/, "") + ".preview.png";
        const write = thumbnailWriteAllowed(out);
        const t = write.allowed ? await renderThumbnail(fp, kind, out) : { ok: false, reason: `not written — ${write.reason}` };
        if (t.ok) { thumbnail = t.outPath; lines.push(`Thumbnail: ${t.outPath} — view_image it to confirm the layout.`); }
        else lines.push(`Thumbnail: ${t.reason}`);
      }
      // The file's own text, whoever wrote it — a PDF the user received is not the user speaking.
      if (report.textPreview) lines.push("", "--- text preview ---", wrapExternalContent(report.textPreview, "preview_document", { file: fp }));

      return { content: lines.join("\n"), metadata: { kind, flags: report.flags, thumbnail } };
    } catch (e) {
      return { content: `Preview failed: ${(e as Error).message}`, isError: true };
    }
  },
};

export const previewTools: ToolDefinition[] = [previewDocument];
