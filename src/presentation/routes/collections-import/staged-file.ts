/**
 * The file a staged upload left in `/tmp/enviria-uploads/<tenant>/<uploadId>`.
 *
 * The wizard's first and third stage both read it, and both used to inline the
 * parsing — including `files[0]` without a check, so an empty directory produced
 * `path.join(uploadPath, undefined)`. It is I/O, so it lives apart from the
 * routes that orchestrate it.
 */

import fs from "fs";
import path from "path";

// Ensure temp directory exists
export const tempDir = "/tmp/enviria-uploads";
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

/**
 * The one file a staged upload directory holds, parsed by extension.
 *
 * Both the analyze and the confirm stage used to inline this, and both read
 * `files[0]` without checking it: an empty upload directory produced
 * `path.join(uploadPath, undefined)` and an unhelpful read error. The CSV branch
 * also left a short row's missing columns `undefined`; they are empty strings
 * here, which is what the record schema expects.
 */
export function readStagedUpload(uploadPath: string): {
  fields: string[];
  records: Record<string, unknown>[];
} {
  const [fileName] = fs.readdirSync(uploadPath);
  if (!fileName) throw new Error(`Upload directory ${uploadPath} contains no files`);

  const fileContent = fs.readFileSync(path.join(uploadPath, fileName), "utf-8");

  if (fileName.endsWith(".json")) {
    const data = JSON.parse(fileContent);
    const records: Record<string, unknown>[] = Array.isArray(data) ? data : [data];
    const [firstRow] = records;
    return { fields: firstRow ? Object.keys(firstRow) : [], records };
  }

  if (fileName.endsWith(".csv")) {
    const [header, ...rows] = fileContent.trim().split("\n");
    const fields = (header ?? "").split(",").map((field) => field.trim());
    const records = rows.map((line) => {
      const values = line.split(",");
      const row: Record<string, unknown> = {};
      fields.forEach((field, i) => {
        row[field] = values[i] ?? "";
      });
      return row;
    });
    return { fields, records };
  }

  return { fields: ["content"], records: [{ content: fileContent }] };
}
