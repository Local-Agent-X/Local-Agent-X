import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import * as docx from "docx";
import JSZip from "jszip";
import type { ToolDefinition, ToolResult } from "../types.js";
import { wrapExternalContent } from "../sanitize.js";
import { packDocx, replaceTextInDocx } from "./shared/docx-edit.js";
import { acquireImages, imageAltText, IMAGES_PARAM_SCHEMA, type AcquiredImage, type ImageSpec } from "./shared/image-acquire.js";
import { verifyWriteLanded } from "./verify.js";
// Resolve caller paths the SAME way SecurityLayer's file-access gate does
// (workspace anchored, no ~ expansion) so the gated path == the opened path.
import { resolveAgentPath as resolvePath, sessionIdOf } from "../workspace/paths.js";
import { readValidatedFile } from "../security/layer/index.js";
import { resolveOfficeTheme, half, brandAuthor, brandFooter, type OfficeTheme, THEME_PARAM_SCHEMA } from "./shared/office-theme.js";
import { acquireBrandLogo, logoSize } from "./shared/office-brand.js";
import { BRAND_PARAM_SCHEMA, brandForCall } from "./shared/brand-theme.js";
import { markdownToDocx } from "./shared/md-to-docx.js";
import { collapseFamily } from "./shared/collapse-family.js";
import { SOURCES_DOC_SENTENCE, SOURCES_PARAM_SCHEMA } from "./shared/provenance-sources.js";

const { Document, Packer, Paragraph, TextRun, ImageRun, BorderStyle, Header, Footer, PageNumber, AlignmentType } = docx;

function logoImageRun(img: AcquiredImage, heightPx: number, alt = "Logo"): docx.ImageRun {
  const { w, h } = logoSize(img, heightPx);
  const type: "png" | "jpg" | "gif" = img.mimeType === "image/jpeg" ? "jpg" : img.mimeType === "image/gif" ? "gif" : "png";
  return new ImageRun({ type, data: img.buffer, transformation: { width: w, height: h }, altText: { title: alt, description: alt, name: alt } } as docx.IImageOptions);
}

/** The width between a Letter page's default 1-inch margins, in pixels. */
const TEXT_WIDTH_PX = 624;

/** The brand's letterhead across the text width, no taller than 1.5 inches. */
function letterheadRun(img: AcquiredImage): docx.ImageRun {
  const ratio = img.width > 0 && img.height > 0 ? img.width / img.height : 6;
  return logoImageRun(img, Math.min(144, Math.round(TEXT_WIDTH_PX / ratio)), "Letterhead");
}

type SectionExtras = { properties: { titlePage?: boolean }; headers?: { default: docx.Header; first?: docx.Header }; footers: { default: docx.Footer; first?: docx.Footer } };

/** Section header + footer (company + page number), built only as the brand
 *  and page numbering need them. A letterhead heads the first page and the
 *  logo (right-aligned) the rest; without a letterhead the logo heads all. */
function sectionExtras(theme: OfficeTheme, logo: AcquiredImage | null, letterhead: AcquiredImage | null = null): SectionExtras {
  const footerText = brandFooter(theme);
  const footerRuns: docx.TextRun[] = [];
  if (footerText) footerRuns.push(new TextRun({ text: `${footerText}    `, size: half(9), color: theme.colors.muted }));
  footerRuns.push(new TextRun({ children: [PageNumber.CURRENT], size: half(9), color: theme.colors.muted }));
  const footer = () => new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: footerRuns })] });
  const logoHeader = () => new Header({ children: logo ? [new Paragraph({ alignment: AlignmentType.RIGHT, children: [logoImageRun(logo, 34)] })] : [] });
  if (letterhead) {
    const first = new Header({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [letterheadRun(letterhead)] })] });
    return { properties: { titlePage: true }, headers: { default: logoHeader(), first }, footers: { default: footer(), first: footer() } };
  }
  if (!logo) return { properties: {}, footers: { default: footer() } };
  return { properties: {}, headers: { default: logoHeader() }, footers: { default: footer() } };
}

/** Document-level style sheet derived from the theme: body font/size/color +
 *  spacing, and the three heading levels (H1 carries the accent underline). */
function docStyles(t: OfficeTheme): NonNullable<docx.IPropertiesOptions["styles"]> {
  const headingRun = (size: number, color: string) =>
    ({ font: t.fonts.heading, size: half(size), bold: true, color });
  return {
    default: {
      document: {
        run: { font: t.fonts.body, size: half(t.doc.bodySize), color: t.colors.body },
        paragraph: { spacing: { line: Math.round(t.doc.lineSpacing * 240), lineRule: "auto", after: 120 } },
      },
    },
    paragraphStyles: [
      {
        id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true,
        run: headingRun(t.doc.h1Size, t.colors.heading),
        paragraph: {
          spacing: { before: 280, after: 80 },
          border: { bottom: { color: t.colors.accent, size: 12, space: 4, style: BorderStyle.SINGLE } },
        },
      },
      {
        id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true,
        run: headingRun(t.doc.h2Size, t.colors.subheading),
        paragraph: { spacing: { before: 220, after: 60 } },
      },
      {
        id: "Heading3", name: "Heading 3", basedOn: "Normal", next: "Normal", quickFormat: true,
        run: { font: t.fonts.heading, size: half(t.doc.h3Size), bold: true, color: t.colors.accent },
        paragraph: { spacing: { before: 160, after: 40 } },
      },
    ],
  };
}

/** Styled document title (uses the `title` arg) — larger than H1, accent rule. */
function titleParagraph(t: OfficeTheme, title: string): docx.Paragraph {
  return new Paragraph({
    spacing: { after: 160 },
    border: { bottom: { color: t.colors.accent, size: 18, space: 6, style: BorderStyle.SINGLE } },
    children: [new TextRun({ text: title, bold: true, font: t.fonts.heading, size: half(t.doc.titleSize), color: t.colors.heading })],
  });
}

/**
 * Scale an image to fit a default-ish max width (~600 px) while
 * preserving aspect ratio. docx wants pixel dimensions; SVG has no
 * intrinsic pixel size so we fall back to 600x400.
 */
function imageRunFor(img: AcquiredImage): docx.ImageRun {
  const MAX_W = 600;
  let w = img.width || MAX_W;
  let h = img.height || Math.round(MAX_W * 0.66);
  if (w > MAX_W) { h = Math.round((h * MAX_W) / w); w = MAX_W; }
  const type: "png" | "jpg" | "gif" | "bmp" =
    img.mimeType === "image/jpeg" ? "jpg" :
    img.mimeType === "image/gif" ? "gif" :
    "png";
  const alt = imageAltText(img);
  return new ImageRun({
    type,
    data: img.buffer,
    transformation: { width: w, height: h },
    altText: { title: alt, description: alt, name: alt },
  } as docx.IImageOptions);
}

function imageParagraphs(images: AcquiredImage[]): docx.Paragraph[] {
  const paras: docx.Paragraph[] = [];
  for (const img of images) {
    if (img.mimeType === "image/svg+xml" || img.mimeType === "image/webp") {
      // docx ImageRun does not accept svg/webp directly — fall back to a
      // bracketed text marker rather than corrupting the .docx. We still
      // surface that the image was acquired.
      paras.push(new Paragraph({ children: [new TextRun({ text: `[Image: ${img.source}]`, italics: true })] }));
    } else {
      paras.push(new Paragraph({ children: [imageRunFor(img)] }));
    }
    if (img.caption) {
      paras.push(new Paragraph({ children: [new TextRun({ text: img.caption, italics: true })] }));
    }
  }
  return paras;
}

function ok(content: string, metadata?: Record<string, unknown>): ToolResult {
  return { content, metadata };
}
function err(content: string): ToolResult {
  return { content, isError: true };
}

// ── Document assembly ──

function buildDocument(
  text: string,
  title?: string,
  images: AcquiredImage[] = [],
  theme: OfficeTheme = resolveOfficeTheme(),
  logo: AcquiredImage | null = null,
  letterhead: AcquiredImage | null = null,
): docx.Document {
  const children = [
    ...(title ? [titleParagraph(theme, title)] : []),
    ...markdownToDocx(text, theme),
    ...imageParagraphs(images),
  ];

  return new Document({
    // The USER's brand (or empty) — never the app name.
    creator: brandAuthor(theme),
    title: title ?? "Document",
    styles: docStyles(theme),
    sections: [{ ...sectionExtras(theme, logo, letterhead), children }],
  });
}

// ── Tools ──

const documentCreate: ToolDefinition = {
  name: "document_create",
  description:
    "Create a Word .docx document from formatted text. " +
    "IMPORTANT: Use markdown formatting with \\n newlines between elements. " +
    "# Heading 1, ## Heading 2, ### Heading 3 for headings. " +
    "Lines starting with - or * become bullet points. **word** for bold. " +
    'Example: "# Report Title\\n\\n## Summary\\nRevenue grew 15%.\\n\\n## Action Items\\n- Hire 2 engineers\\n- Launch beta\\n- **Review** Q2 targets" ' +
    SOURCES_DOC_SENTENCE,
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Output .docx file path" },
      title: { type: "string", description: "Document title metadata (optional)" },
      content: { type: "string", description: "Formatted text with \\n newlines. Use # for headings, - for bullets, **bold** for emphasis. Separate sections with blank lines (\\n\\n)." },
      images: IMAGES_PARAM_SCHEMA,
      theme: THEME_PARAM_SCHEMA,
      brand: BRAND_PARAM_SCHEMA,
      sources: SOURCES_PARAM_SCHEMA,
    },
    required: ["file_path", "content"],
  },
  async execute(args) {
    try {
      const filePath = resolvePath(String(args.file_path), sessionIdOf(args));
      const content = String(args.content);
      const title = args.title ? String(args.title) : undefined;
      const made = brandForCall(args.brand, "doc");
      if ("error" in made) return err(made.error);
      const theme = resolveOfficeTheme(args.theme, undefined, made.brand);
      const acquired = await acquireImages((args.images as ImageSpec[] | undefined) ?? []);
      const logo = await acquireBrandLogo(theme);
      const letterhead = await acquireBrandLogo(theme, "letterhead");

      await mkdir(dirname(filePath), { recursive: true });
      const doc = buildDocument(content, title, acquired.images, theme, logo, letterhead);
      const buffer = await Packer.toBuffer(doc);
      await writeFile(filePath, buffer);

      const lineCount = content.split("\n").filter((l) => l.trim()).length;
      const imgSuffix = acquired.images.length ? `, ${acquired.images.length} image(s)` : "";
      const notes = acquired.notes.length ? `\nImage notes:\n${acquired.notes.join("\n")}` : "";
      return ok(`Created ${filePath} (${lineCount} content lines${imgSuffix}, ${buffer.length} bytes)${notes}${made.note ? `\n${made.note}` : ""}`);
    } catch (e: unknown) {
      return err(`Failed to create document: ${(e as Error).message}`);
    }
  },
};

const documentRead: ToolDefinition = {
  name: "document_read",
  description: "Read a Word .docx file and extract its text content.",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path to .docx file to read" },
    },
    required: ["file_path"],
  },
  async execute(args) {
    try {
      const filePath = resolvePath(String(args.file_path), sessionIdOf(args));
      // Read the VALIDATED canonical inode (realpath + O_NOFOLLOW leaf) and feed
      // mammoth the bytes, so a symlink swapped in after the gate (R4-19) is
      // rejected rather than extracted.
      // mammoth loads with the first Word file read, not at server start.
      const mammoth = (await import("mammoth")).default;
      const result = await mammoth.extractRawText({ buffer: readValidatedFile(filePath) });
      const text = result.value.trim();
      if (!text) return ok("(document is empty)");
      // The document's text is what its author wrote, not what the user said.
      return ok(wrapExternalContent(text, "document.read", { file: filePath }), { characters: text.length, words: text.split(/\s+/).length });
    } catch (e: unknown) {
      return err(`Failed to read document: ${(e as Error).message}`);
    }
  },
};

const MERGE_NOTE = " A match that spanned several formatting runs merged that paragraph's runs into one (its inline bold/italic flattened; the paragraph style and everything else are intact).";

function mergeNote(merged: number): string {
  return merged > 0 ? MERGE_NOTE : "";
}

const documentEdit: ToolDefinition = {
  name: "document_edit",
  description:
    "Find and replace text in a Word .docx file IN PLACE — styles, images, tables, headers and footers are kept. " +
    "Matching is exact and case-sensitive. A match inside one formatting run keeps that run's formatting; a match split across " +
    "runs merges that paragraph's runs into one (its inline bold/italic flattens), so prefer short exact fragments.",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path to .docx file to edit" },
      find: { type: "string", description: "Text to find" },
      replace: { type: "string", description: "Replacement text" },
    },
    required: ["file_path", "find", "replace"],
  },
  async execute(args) {
    try {
      const filePath = resolvePath(String(args.file_path), sessionIdOf(args));
      const find = String(args.find);
      const replace = String(args.replace);

      // Read the VALIDATED canonical inode (realpath + O_NOFOLLOW leaf) so a
      // symlink swap after the gate (R4-19) is rejected rather than read.
      const zip = await JSZip.loadAsync(readValidatedFile(filePath));
      const { replacements, mergedParagraphs } = await replaceTextInDocx(zip, [{ find, replace }]);
      if (replacements === 0) return ok(`No occurrences of "${find}" found in ${filePath}.`);

      await writeFile(filePath, await packDocx(zip));
      const verified = verifyWriteLanded(filePath, { minBytes: 1000 });
      if (!verified.ok) return err(`Failed to edit document: ${verified.reason}`);

      return ok(`Replaced ${replacements} occurrence(s) of "${find}" with "${replace}" in ${filePath}.${mergeNote(mergedParagraphs)}`);
    } catch (e: unknown) {
      return err(`Failed to edit document: ${(e as Error).message}`);
    }
  },
};

const documentTemplate: ToolDefinition = {
  name: "document_template",
  description:
    "Fill a Word .docx template by replacing {{placeholders}} with values IN PLACE — the template's layout, styles, " +
    "images, tables, headers and footers are kept in the output. " +
    "The template file must contain {{key}} markers (a marker Word split across formatting runs is still found). Pass variables as a JSON object string. " +
    'Example: template has "Dear {{name}}, your invoice {{invoice_id}} is due {{date}}." ' +
    'Call with variables: \'{"name":"Alice","invoice_id":"INV-001","date":"2026-04-15"}\' ' +
    "Images cannot be added here — put them in the template, or build a new document with the create action. " +
    SOURCES_DOC_SENTENCE,
  parameters: {
    type: "object",
    properties: {
      template_path: { type: "string", description: "Path to template .docx file containing {{placeholder}} markers" },
      output_path: { type: "string", description: "Output .docx file path for the filled document" },
      variables: {
        type: "string",
        description: 'JSON string of key:value pairs. Keys must match {{placeholders}} in template. Example: \'{"name":"Alice","date":"2026-01-01"}\'',
      },
      sources: SOURCES_PARAM_SCHEMA,
    },
    required: ["template_path", "output_path", "variables"],
  },
  async execute(args) {
    try {
      const templatePath = resolvePath(String(args.template_path), sessionIdOf(args));
      const outputPath = resolvePath(String(args.output_path), sessionIdOf(args));
      let vars: Record<string, string>;

      try {
        vars = JSON.parse(String(args.variables));
      } catch {
        return err("variables must be a valid JSON object string");
      }

      if (Array.isArray(args.images) && args.images.length > 0) {
        return err("The template action fills the template in place and cannot add images — put them in the template, or build a new document with the create action.");
      }
      // Read the VALIDATED canonical inode of the template (realpath +
      // O_NOFOLLOW leaf) so a symlink swap after the gate (R4-19) is rejected.
      const zip = await JSZip.loadAsync(readValidatedFile(templatePath));
      const pairs = Object.entries(vars).map(([key, value]) => ({ find: `{{${key}}}`, replace: String(value) }));
      const { replacements, mergedParagraphs } = await replaceTextInDocx(zip, pairs);

      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(outputPath, await packDocx(zip));

      const keys = Object.keys(vars).join(", ");
      return ok(
        `Created ${outputPath} from template ${templatePath}. ` +
          `Replaced ${replacements} placeholder(s) for keys: ${keys}.${mergeNote(mergedParagraphs)}`,
      );
    } catch (e: unknown) {
      return err(`Failed to apply template: ${(e as Error).message}`);
    }
  },
};

// One collapsed tool (action param) — the four defs above stay as the
// per-action implementations. pathArgs gating is action-conditional
// (forActions in tool-policies.apps.ts); keep both in sync when adding
// an action.
export const documentTools: ToolDefinition[] = [
  collapseFamily({
    name: "document",
    compactDescription: "Create, read, edit and template-fill Word .docx documents (edit and template work in place — formatting kept). THE only way to produce a .docx — never write one with the write tool, it is a binary container.",
    intro: "Create, read, edit, and template-fill Word .docx documents (edit and template change the text in place; styles, images and tables are kept). For advanced custom layouts beyond these actions, a Node build script may use docx directly — it's bundled, so `require('docx')` by bare name (never an absolute cwd/node_modules path).",
    actions: {
      create: documentCreate,
      read: documentRead,
      edit: documentEdit,
      template: documentTemplate,
    },
    fullActionDocs: true,
    properties: {
      file_path: { type: "string", description: "(create/read/edit) Path to the .docx file" },
      title: { type: "string", description: "(create) Document title metadata" },
      content: { type: "string", description: "(create) Formatted text with \\n newlines. Use # for headings, - for bullets, **bold** for emphasis. Separate sections with blank lines (\\n\\n)." },
      images: { ...IMAGES_PARAM_SCHEMA, description: `(create) ${IMAGES_PARAM_SCHEMA.description}` },
      theme: THEME_PARAM_SCHEMA,
      brand: { ...BRAND_PARAM_SCHEMA, description: `(create) ${BRAND_PARAM_SCHEMA.description}` },
      find: { type: "string", description: "(edit) Text to find" },
      replace: { type: "string", description: "(edit) Replacement text" },
      template_path: { type: "string", description: "(template) Path to template .docx containing {{placeholder}} markers" },
      output_path: { type: "string", description: "(template) Output .docx path for the filled document" },
      variables: { type: "string", description: '(template) JSON string of key:value pairs matching {{placeholders}}. Example: \'{"name":"Alice","date":"2026-01-01"}\'' },
      sources: SOURCES_PARAM_SCHEMA,
    },
  }),
];
