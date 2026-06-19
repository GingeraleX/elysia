/**
 * The uploads tree, resolved from this file rather than from `cwd`.
 *
 * The hop count used to be the fragile part: `../../../uploads` was correct only
 * while the module sat three levels below the backend root, so moving the file
 * (it has moved twice: out of the single-file handler, then into
 * `presentation/ws`) silently relocated the tree to `<backend>/src/uploads`. The
 * test caught it, but a fixed number should not have to be re-counted.
 *
 * So the root is found instead of counted: walk up from this file until the
 * directory that contains `package.json` — the backend root by definition — and
 * anchor `uploads/` there. `UPLOADS_ROOT_OVERRIDE` exists for the deployment
 * cases where the tree is a mounted volume rather than a sibling directory.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function backendRoot(from: string): string {
  let current = resolve(from);
  while (true) {
    if (existsSync(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) {
      // Unreachable in a real checkout; falling back to `from` would write
      // uploads into the source tree, which is the bug this replaced.
      throw new Error(`No package.json above ${from}: cannot resolve the backend root`);
    }
    current = parent;
  }
}

export const UPLOADS_ROOT =
  process.env.UPLOADS_ROOT_OVERRIDE ?? join(backendRoot(import.meta.dir), "uploads");

/** `uploads/<tenant>/<collection>` — where source files are kept for download. */
export function uploadsDirFor(tenantId: string, collectionName: string): string {
  return `${UPLOADS_ROOT}/${tenantId}/${collectionName}`;
}
