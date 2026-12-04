import { PDFDocument, PDFPage, PDFFont, rgb, StandardFonts } from "pdf-lib";
import { sha256, MAX_FILE_SIZE } from "@axa-sign/shared";

export interface SignaturePlacement {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  name: string;
  date?: Date;
  imageData?: string; // PNG or JPEG base64 data URL
}

export interface PdfSignResult {
  buffer: Buffer;
  sha256After: string;
  signatureCount: number;
}

export interface CertificateParticipantData {
  name: string;
  email: string;
  role: string;
  signatureType: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  authenticationMethod: string | null;
  consentAcceptedAt: Date | null;
  authenticatedAt: Date | null;
  viewedAt: Date | null;
  signedAt: Date | null;
}

export interface CertificateOptions {
  contractTitle: string;
  contractId: string;
  documentHash?: string;
  originalDocumentHash?: string;
  finalDocumentHash?: string;
  generatedAt?: Date;
  completedAt: Date | null;
  participants: Array<
    | CertificateParticipantData
    | {
        name: string;
        email: string;
        role: string;
        signedAt: Date;
      }
  >;
  serialNumber: string;
  issuer: string;
}

/**
 * Applies one or more signatures to a PDF and returns the sealed buffer.
 */
export async function applySignatures(
  pdfBuffer: Buffer,
  placements: SignaturePlacement[]
): Promise<PdfSignResult> {
  const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  for (const p of placements) {
    if (p.page < 1 || p.page > pdfDoc.getPageCount()) {
      throw new Error(`Invalid page number: ${p.page}`);
    }

    const page = pdfDoc.getPage(p.page - 1);
    const { width, height } = page.getSize();

    // Place a signature box
    page.drawRectangle({
      x: p.x,
      y: height - p.y - p.height,
      width: p.width,
      height: p.height,
      borderColor: rgb(0.1, 0.1, 0.18),
      borderWidth: 1,
      color: rgb(0.98, 0.98, 1),
    });

    // Embed the image before text so opaque signature backgrounds do not hide the timestamp.
    if (p.imageData) {
      try {
        const img = await embedImage(pdfDoc, p.imageData);
        if (img) {
          page.drawImage(img, {
            x: p.x + 2,
            y: height - p.y - p.height + 2,
            width: p.width - 4,
            height: Math.min(p.height - 4, (p.width - 4) * 0.4),
          });
        }
      } catch {
        // Fall back to text-only signature if image fails
      }
    }

    // Draw name in script-style vicinity
    page.drawText(p.name, {
      x: p.x + 6,
      y: height - p.y - p.height + 8,
      size: 14,
      font,
      color: rgb(0.05, 0.05, 0.12),
    });

    // Draw timestamp
    const timestamp = (p.date || new Date()).toISOString();
    page.drawText(timestamp, {
      x: p.x + 6,
      y: height - p.y - p.height + 24,
      size: 7,
      font,
      color: rgb(0.4, 0.4, 0.5),
    });
  }

  const bytes = await pdfDoc.save({ useObjectStreams: true });
  const buffer = Buffer.from(bytes);

  return {
    buffer,
    sha256After: sha256(buffer),
    signatureCount: placements.length,
  };
}

function formatUtcTimestamp(date: Date | null | undefined): string {
  if (!date) return "Not recorded";
  return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function formatAuthMethod(method: string | null | undefined): string {
  if (!method) return "Not recorded";
  switch (method) {
    case "session-token":
      return "Unique signing session token";
    case "email-link":
      return "Email signing link";
    case "otp":
      return "One-time passcode (OTP)";
    default:
      return method;
  }
}

/**
 * Sanitizes any user-provided string against the PDF font's own supported
 * character set, iterating by Unicode code point and stripping control chars.
 */
export function sanitizeForPdfFont(
  input: string,
  supportedCodePoints: Set<number>
): { text: string; replaced: boolean } {
  let text = "";
  let replaced = false;

  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    // Strip ASCII and C1 control characters
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      continue;
    }
    if (supportedCodePoints.has(cp)) {
      text += ch;
    } else {
      text += "?";
      replaced = true;
    }
  }

  return { text, replaced };
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  if (text.length === 0) return [""];
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = "";
    }
    if (font.widthOfTextAtSize(word, size) <= maxWidth) {
      current = word;
    } else {
      let chunk = "";
      for (const ch of word) {
        const nextChunk = chunk + ch;
        if (font.widthOfTextAtSize(nextChunk, size) > maxWidth && chunk.length > 0) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = nextChunk;
        }
      }
      current = chunk;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Generates a completion certificate PDF with all signing evidence.
 */
export async function generateCertificate(
  options: CertificateOptions
): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const supportedChars = new Set<number>(font.getCharacterSet());

  const PAGE_WIDTH = 612;
  const PAGE_HEIGHT = 792;
  const MARGIN_X = 60;
  const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
  const BOTTOM_MARGIN = 75;

  let anyCharacterReplaced = false;
  const sanitize = (raw: string): string => {
    const result = sanitizeForPdfFont(raw, supportedChars);
    if (result.replaced) anyCharacterReplaced = true;
    return result.text;
  };

  const addPageWithBorder = (): { page: PDFPage; y: number } => {
    const p = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    p.drawRectangle({
      x: 36,
      y: 36,
      width: PAGE_WIDTH - 72,
      height: PAGE_HEIGHT - 72,
      borderColor: rgb(0.1, 0.1, 0.18),
      borderWidth: 1.5,
    });
    return { page: p, y: PAGE_HEIGHT - 70 };
  };

  let { page, y } = addPageWithBorder();

  const ensureSpace = (neededHeight: number) => {
    if (y - neededHeight < BOTTOM_MARGIN) {
      ({ page, y } = addPageWithBorder());
    }
  };

  const drawWrapped = (
    rawText: string,
    opts: {
      size?: number;
      useBold?: boolean;
      color?: ReturnType<typeof rgb>;
      indent?: number;
      lineGap?: number;
    } = {}
  ) => {
    const size = opts.size ?? 9;
    const activeFont = opts.useBold ? boldFont : font;
    const color = opts.color ?? rgb(0.12, 0.12, 0.16);
    const indent = opts.indent ?? 0;
    const lineGap = opts.lineGap ?? size + 4;
    const safe = sanitize(rawText);
    const lines = wrapText(safe, activeFont, size, CONTENT_WIDTH - indent);

    for (const line of lines) {
      ensureSpace(lineGap);
      page.drawText(line, {
        x: MARGIN_X + indent,
        y,
        size,
        font: activeFont,
        color,
      });
      y -= lineGap;
    }
  };

  // Header
  drawWrapped("CERTIFICATE OF COMPLETION", {
    size: 16,
    useBold: true,
    color: rgb(0.1, 0.1, 0.18),
    lineGap: 20,
  });
  drawWrapped("AXA SIGN - Document Signing Service", {
    size: 9,
    color: rgb(0.4, 0.4, 0.5),
    lineGap: 18,
  });

  const generatedAt = options.generatedAt ?? new Date();
  const originalHash = options.originalDocumentHash ?? options.documentHash ?? "Not recorded";
  const finalHash = options.finalDocumentHash ?? options.documentHash ?? "Not recorded";

  drawWrapped(`Serial Number: ${options.serialNumber}`, { size: 9, color: rgb(0.35, 0.35, 0.42) });
  drawWrapped(`Generated: ${formatUtcTimestamp(generatedAt)}`, { size: 9, color: rgb(0.35, 0.35, 0.42) });
  y -= 6;

  drawWrapped(`Contract Title: ${options.contractTitle}`, { size: 11, useBold: true, lineGap: 15 });
  drawWrapped(`Contract ID: ${options.contractId}`, { size: 9 });
  drawWrapped(`Completed: ${formatUtcTimestamp(options.completedAt)}`, { size: 9 });
  drawWrapped(`Original document SHA-256 (as sent for signature): ${originalHash}`, {
    size: 8,
    color: rgb(0.3, 0.3, 0.38),
    lineGap: 12,
  });
  drawWrapped(`Final sealed document SHA-256: ${finalHash}`, {
    size: 8,
    color: rgb(0.3, 0.3, 0.38),
    lineGap: 16,
  });

  drawWrapped("Signers & Signing Evidence", {
    size: 11,
    useBold: true,
    color: rgb(0.1, 0.1, 0.18),
    lineGap: 16,
  });

  options.participants.forEach((rawParticipant, idx) => {
    const p: CertificateParticipantData = {
      name: rawParticipant.name,
      email: rawParticipant.email,
      role: rawParticipant.role,
      signatureType: "signatureType" in rawParticipant ? rawParticipant.signatureType : null,
      ipAddress: "ipAddress" in rawParticipant ? rawParticipant.ipAddress : null,
      userAgent: "userAgent" in rawParticipant ? rawParticipant.userAgent : null,
      authenticationMethod:
        "authenticationMethod" in rawParticipant ? rawParticipant.authenticationMethod : null,
      consentAcceptedAt:
        "consentAcceptedAt" in rawParticipant ? rawParticipant.consentAcceptedAt : null,
      authenticatedAt:
        "authenticatedAt" in rawParticipant ? rawParticipant.authenticatedAt : null,
      viewedAt: "viewedAt" in rawParticipant ? rawParticipant.viewedAt : null,
      signedAt: rawParticipant.signedAt ?? null,
    };

    ensureSpace(130);
    drawWrapped(`Signer ${idx + 1}: ${p.name} (${p.role.toUpperCase()})`, {
      size: 10,
      useBold: true,
      lineGap: 14,
    });
    drawWrapped(`Invitation sent to: ${p.email}`, { size: 9, indent: 10 });
    drawWrapped(
      "The signer accessed the document through a unique link sent to the address above.",
      { size: 8, indent: 10, color: rgb(0.35, 0.35, 0.42), lineGap: 12 }
    );
    drawWrapped(`Signature Type: ${p.signatureType || "Not recorded"}`, { size: 9, indent: 10 });
    drawWrapped(
      `Authentication recorded: ${formatAuthMethod(p.authenticationMethod)}`,
      { size: 9, indent: 10 }
    );
    drawWrapped(`IP Address: ${p.ipAddress || "Not recorded"}`, { size: 9, indent: 10 });
    drawWrapped(`User-Agent: ${p.userAgent || "Not recorded"}`, { size: 9, indent: 10 });
    drawWrapped(`Consent Accepted: ${formatUtcTimestamp(p.consentAcceptedAt)}`, {
      size: 9,
      indent: 10,
    });
    drawWrapped(`Authenticated: ${formatUtcTimestamp(p.authenticatedAt)}`, {
      size: 9,
      indent: 10,
    });
    drawWrapped(`Document Viewed: ${formatUtcTimestamp(p.viewedAt)}`, {
      size: 9,
      indent: 10,
    });
    drawWrapped(`Document Signed: ${formatUtcTimestamp(p.signedAt)}`, {
      size: 9,
      indent: 10,
    });
    y -= 8;
  });

  if (anyCharacterReplaced) {
    ensureSpace(32);
    drawWrapped(
      "Note: Some characters could not be displayed in this font and were replaced with '?'. Original values are stored in the system.",
      { size: 8, color: rgb(0.45, 0.3, 0.1), lineGap: 12 }
    );
  }

  ensureSpace(30);
  y -= 4;
  drawWrapped(`Issued by ${options.issuer}`, { size: 9, color: rgb(0.3, 0.3, 0.38) });

  return Buffer.from(await pdfDoc.save());
}

/**
 * Generates a document thumbnail (simple text bridge — real rendering uses a worker).
 */
export async function extractPdfMetadata(pdfBuffer: Buffer) {
  const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  return {
    pageCount: pdfDoc.getPageCount(),
    title: pdfDoc.getTitle() || undefined,
    author: pdfDoc.getAuthor() || undefined,
    subject: pdfDoc.getSubject() || undefined,
    creator: pdfDoc.getCreator() || undefined,
    hasEncryption: pdfDoc.isEncrypted,
    approximateSize: pdfBuffer.length,
  };
}

/**
 * Validates a PDF buffer is parseable and within limits.
 */
export async function validatePdf(pdfBuffer: Buffer): Promise<{ valid: boolean; error?: string }> {
  if (pdfBuffer.byteLength > MAX_FILE_SIZE) {
    return { valid: false, error: "PDF exceeds maximum allowed size" };
  }
  try {
    await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
    return { valid: true };
  } catch {
    return { valid: false, error: "Invalid or corrupt PDF file" };
  }
}

async function embedImage(pdfDoc: PDFDocument, imageData: string) {
  const base64 = imageData.replace(/^data:image\/[a-z]+;base64,/i, "");
  let bytes: Uint8Array;
  let isPng = false;

  const mimeMatch = imageData.match(/data:image\/([a-z]+);base64,/i);
  const mime = mimeMatch?.[1]?.toLowerCase();
  bytes = Uint8Array.from(Buffer.from(base64, "base64"));
  isPng = mime === "png";

  if (isPng) {
    return pdfDoc.embedPng(bytes);
  }
  return pdfDoc.embedJpg(bytes);
}