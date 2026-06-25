/**
 * The credentials a response must not carry.
 *
 * The backend decrypts a tenant's credentials because it has to call the
 * provider with them. It has no reason to hand them back out. The config
 * routes are addressed by a `user_id` in the path, so a response that carries
 * a provider key in the clear hands a working credential to anybody who can
 * reach the route.
 *
 * The rule lives in the domain (`maskSettingsSecrets` / `maskFrontendSecrets`),
 * which is also where the list of secret fields lives — the same list the
 * crypto module encrypts. This module is only the shape a route needs: a
 * backend config and a frontend config, each in the form the wire uses.
 *
 * Every copy is a copy. The object the backend keeps in memory stays in the
 * clear, because that is the one the provider calls are made with; only what
 * leaves the process is masked.
 */
import type { BackendConfig, FrontendConfig } from "../../domain/config/defaults";
import { maskFrontendSecrets, maskSettingsSecrets } from "../../domain/config/secret-fields";
import { withoutErpSettings } from "../../domain/config/erp-secrets";

/** A backend config whose credentials are masked. */
export function redactBackendConfig(backend: BackendConfig): BackendConfig {
  return { ...backend, settings: maskSettingsSecrets(withoutErpSettings(backend.settings)) };
}

/** A frontend config whose credentials are masked. */
export function redactFrontendConfig(frontend: FrontendConfig): FrontendConfig {
  return maskFrontendSecrets(frontend);
}
