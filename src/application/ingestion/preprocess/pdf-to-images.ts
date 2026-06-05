/**
 * PDF → JPEG images via pdftoppm (poppler-utils).
 *
 * pdftoppm is part of the poppler-utils package, standard on Ubuntu/Debian
 * servers. Install: `apt install poppler-utils`.
 *
 * Each PDF page is rendered at 120 DPI → JPEG. The resulting image/* files
 * can be sent directly to the Qwen3-VL vision model on port 8083.
 *
 * Returns [] if pdftoppm is not installed or fails — the caller falls back
 * to raw PDF (or, in local mode, to a chunked low-density text path). That
 * silent empty-array contract is what the extract-pdf branch reads as "the
 * image path is not viable here"; a throw would change the outcome.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawFilePayload } from "./types";

export function convertPdfToImages(file: RawFilePayload): RawFilePayload[] {
  try {
    const dir = tmpdir();
    const ts = Date.now();
    const inPdf = join(dir, `ea_pdf_${ts}.pdf`);
    const outPfx = join(dir, `ea_img_${ts}`);

    writeFileSync(inPdf, Buffer.from(file.content_b64, "base64"));

    // -jpeg: output JPEG | -r 120: 120 DPI (readable + manageable size)
    const result = spawnSync("pdftoppm", ["-jpeg", "-r", "120", inPdf, outPfx], {
      timeout: 60_000, // 60s hard cap — even huge PDFs should render within this
      stdio: "ignore",
    });

    // Clean up input regardless of result
    try {
      unlinkSync(inPdf);
    } catch {
      /* ok */
    }

    if (result.status !== 0) return []; // pdftoppm not available or failed

    // Collect JPEG files named <outPfx>-NN.jpg (sorted = page order)
    const prefix = `ea_img_${ts}`;
    const pageFiles = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".jpg"))
      .sort();

    if (pageFiles.length === 0) return [];

    const total = pageFiles.length;
    const pages: RawFilePayload[] = [];

    for (const [i, pageFile] of pageFiles.entries()) {
      const p = join(dir, pageFile);
      try {
        const data = readFileSync(p);
        pages.push({
          filename: total > 1 ? `${file.filename} (Page ${i + 1}/${total})` : file.filename,
          content_b64: data.toString("base64"),
          mime_type: "image/jpeg",
        });
        try {
          unlinkSync(p);
        } catch {
          /* ok */
        }
      } catch {
        /* skip unreadable page */
      }
    }

    return pages;
  } catch {
    return []; // pdftoppm not installed or any other error
  }
}
