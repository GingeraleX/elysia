/**
 * The composition root's public surface.
 *
 * `createApp()` and the `App` type are what the outside world imports — Eden in
 * the frontend resolves `backend/src/app` for the route tree, and the bootstrap
 * uses the same entry. Keeping this module as the stable import point means the
 * file layout inside `app/` can change without breaking the typed client.
 */
export { createApp } from "./app";
export type { App } from "./app";
