/**
 * A tiny but genuine PDF, built at test time so byte offsets in the xref are
 * always correct. pdf-parse reads it, which is what lets the text fallback be
 * characterised end to end instead of only through its failure paths.
 */

/** Builds a one-page PDF whose content stream draws `lines`, one `Tj` each. */
export function buildPdf(lines: string[]): string {
  const stream =
    lines.length === 0
      ? "BT ET"
      : ["BT /F1 12 Tf 72 712 Td", ...lines.map((line) => `(${line}) Tj`), "ET"].join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });

  const xref = body.length;
  body +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return Buffer.from(body, "latin1").toString("base64");
}
