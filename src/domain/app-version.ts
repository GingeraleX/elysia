/**
 * The version this build reports.
 *
 * Read from the manifest rather than declared again beside it: the release step
 * bumps one file, and a stale literal in a route cannot survive it. Two routes
 * used to answer `"1.0.0"` while the repository was at 0.9.0 — a number nobody
 * could act on, in an endpoint operators read precisely to find out what they
 * are running.
 *
 * The import is static, so `bun build` inlines the manifest into the bundle and
 * the running process does not need the file on disk.
 */
import manifest from "../../package.json";

export const APP_VERSION: string = manifest.version;
