/**
 * The uploads tree, resolved from this file rather than from `cwd`.
 *
 * `import.meta.dir` here is `<backend>/src/ws/process-collection`, so three
 * levels up is the backend root the previous single-file handler reached with
 * two — the depth is the reason this lives in one named module instead of being
 * repeated inline.
 */
export const UPLOADS_ROOT = `${import.meta.dir}/../../../uploads`;

/** `uploads/<tenant>/<collection>` — where source files are kept for download. */
export function uploadsDirFor(tenantId: string, collectionName: string): string {
  return `${UPLOADS_ROOT}/${tenantId}/${collectionName}`;
}
