import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import type { ConfigPort, TenantPort } from "./route-deps";
import { detectLocale, getMessages } from "../../domain/locales";
import { isSuperAdminEmail } from "../middleware/super-admin";
import { asJwtPayload, extractToken } from "../middleware/tenancy";
import { STATUS_BY_CODE, SUCCESS_STATUS } from "../http/errors";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import { invites } from "../../infrastructure/persistence/repositories/invite-repository";
import { hashInviteToken, inviteState } from "../../application/auth/invite";
import { resolveSession } from "../../application/auth/session";
import { issueGuestSession } from "../../application/auth/guest-session";
import { logError, logInfo } from "../../shared/pipeline-logger";

/**
 * How long a session token is good for.
 *
 * `exp` is mandatory on every token: tokens used to be issued with no expiry
 * at all, so a leaked token stayed valid forever.
 */
function tokenTtlHours(): number {
  return Math.max(1, parseInt(process.env.JWT_TTL_HOURS ?? "24", 10) || 24);
}

/**
 * Authentication endpoints. Registration and login need the decorated context
 * (`weaviateService`, `jwt`), so they take the decorated app. The chained return
 * is what carries the two route literals into `MergedRoutes` — the same reason
 * every other factory returns its chain rather than the app it was handed.
 */
export function createAuthRoutes(app: DecoratedApp, weaviateService: TenantPort & ConfigPort) {
  return (
    app
      .post(
        "/auth/register",
        async ({ body, set, headers }) => {
          // Detect locale from Accept-Language header (outside try block for error handling)
          const locale = detectLocale(headers["accept-language"]);
          const msg = getMessages(locale);

          try {
            const { email, password, company_name } = body;

            // Validate input
            if (!email || !password) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                message: msg.auth.emailPasswordRequired,
              };
            }

            if (password.length < 6) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                message: msg.auth.passwordTooShort,
              };
            }

            if (!/(?=.*[a-zA-Z])(?=.*\d)/.test(password)) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                message: msg.auth.passwordMustContainLettersAndNumbers,
              };
            }

            // Check if user already exists
            const existingUser = await accounts.findByEmail(email);

            if (existingUser) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                message: msg.auth.userAlreadyExists,
              };
            }

            // Hash password. Bun.password is the runtime's own bcrypt/argon2
            // implementation, so the native `bcrypt` binding is no longer a
            // dependency; bcrypt output here stays compatible with the hashes
            // already in PostgreSQL ($2b$).
            const passwordHash = await Bun.password.hash(password, {
              algorithm: "bcrypt",
              cost: 10,
            });

            // Invite-link registration: join an existing tenant as a USER
            // instead of founding a new one. The account still lands PENDING
            // (the tenant admin approves it in the Access panel), so a link
            // forwarded against the admin's will buys a place in the queue,
            // never access.
            const inviteToken = (body.invite_token ?? "").trim();
            if (inviteToken) {
              const invite = await invites.findByTokenHash(hashInviteToken(inviteToken));
              if (!invite || inviteState(invite) !== "active") {
                set.status = STATUS_BY_CODE.invalid_input;
                return { success: false, message: msg.auth.inviteInvalid };
              }

              const invitedAutoApproved = isSuperAdminEmail(email);
              const user = await accounts.create({
                email,
                passwordHash,
                name: email.split("@")[0] || email,
                tenantId: invite.tenantId,
                role: "USER",
                status: invitedAutoApproved ? "APPROVED" : "PENDING",
                approvedAt: invitedAutoApproved ? new Date() : null,
                approvedBy: invitedAutoApproved ? "allowlist" : null,
              });

              // Single-use: the conditional update decides the race. A loser
              // rolls its account back rather than joining on a spent link.
              const claimed = await invites.claim(invite.id, user.id);
              if (!claimed) {
                await accounts.remove(user.id);
                set.status = STATUS_BY_CODE.invalid_input;
                return { success: false, message: msg.auth.inviteInvalid };
              }

              // The tenant's shared USER role — created by the first invited
              // registration, reused by every later one. No new tenant and no
              // default config: the invited join a workspace that has both.
              const userRoleId = `role-user-${invite.tenantId}`;
              if (!(await weaviateService.getRole(userRoleId))) {
                await weaviateService.createRole(userRoleId, invite.tenantId, "user", [
                  "read_collections",
                ]);
              }
              await weaviateService.assignUserToTenant(user.id, invite.tenantId, userRoleId);

              return {
                success: true,
                message: invitedAutoApproved
                  ? msg.auth.registrationSuccessful
                  : msg.auth.registrationPendingInvite,
                status: user.status,
                tenant_id: invite.tenantId,
                user_id: user.id,
                user: { id: user.id, email: user.email, name: user.name },
              };
            }

            // Generate tenant ID first
            const tenantId = `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            const tenantName = company_name || email.split("@")[0] || email;

            // Create user in PostgreSQL with tenantId.
            // `status` starts PENDING: registration is open to the internet, so a new
            // account cannot reach any AI feature (or GPU budget) until an OWNER
            // approves it. Allowlisted super-admins skip the queue.
            const autoApproved = isSuperAdminEmail(email);
            const user = await accounts.create({
              email,
              passwordHash,
              name: tenantName,
              tenantId: tenantId,
              role: "ADMIN",
              status: autoApproved ? "APPROVED" : "PENDING",
              approvedAt: autoApproved ? new Date() : null,
              approvedBy: autoApproved ? "allowlist" : null,
            });

            // Create tenant in Weaviate

            await weaviateService.createTenant(tenantId, tenantName, user.id);

            // Create default ADMIN role in Weaviate
            const adminRoleId = `role-admin-${tenantId}`;
            await weaviateService.createRole(adminRoleId, tenantId, "admin", [
              "read_collections",
              "write_collections",
              "delete_collections",
              "manage_users",
              "manage_roles",
            ]);

            // Assign user to tenant with ADMIN role
            await weaviateService.assignUserToTenant(user.id, tenantId, adminRoleId);

            // Create default config with placeholder/working data
            const defaultConfigId = `config-${tenantId}-default`;
            await weaviateService.saveTenantConfig({
              id: defaultConfigId,
              tenant_id: tenantId,
              user_id: user.id,
              name: "Default Config",
              is_default: true,
            });

            return {
              success: true,
              // The UI renders `message` verbatim, so a pending signup explains itself
              // without needing a new screen.
              message: autoApproved
                ? msg.auth.registrationSuccessful
                : msg.auth.registrationPending,
              status: user.status,
              tenant_id: tenantId,
              user_id: user.id,
              user: {
                id: user.id,
                email: user.email,
                name: user.name,
              },
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Registration failed";
            logError("[AUTH] Registration error:", message);
            set.status = STATUS_BY_CODE.internal;
            return {
              success: false,
              message: msg.auth.registrationFailed,
            };
          }
        },
        {
          body: t.Object({
            email: t.String({ format: "email" }),
            password: t.String(),
            company_name: t.Optional(t.String()),
            invite_token: t.Optional(t.String()),
          }),
        },
      )

      // Login endpoint
      .post(
        "/auth/login",
        async ({ body, jwt, set, headers }) => {
          // Detect locale from Accept-Language header
          const locale = detectLocale(headers["accept-language"]);
          const msg = getMessages(locale);

          try {
            const { email, password } = body;

            // Validate input
            if (!email || !password) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                message: msg.auth.emailPasswordRequired,
              };
            }

            // Find user by email
            const user = await accounts.findByEmail(email);

            if (!user) {
              set.status = STATUS_BY_CODE.unauthorized;
              return {
                success: false,
                message: msg.auth.invalidEmailOrPassword,
              };
            }

            // Verify password — Bun.password detects the stored algorithm, so
            // pre-existing bcrypt hashes verify unchanged.
            const isPasswordValid = await Bun.password.verify(password, user.passwordHash);
            if (!isPasswordValid) {
              set.status = STATUS_BY_CODE.unauthorized;
              return {
                success: false,
                message: msg.auth.invalidEmailOrPassword,
              };
            }

            // ── Approval gate ──────────────────────────────────────────────────
            // A self-registered account cannot sign in until a super-admin approves
            // it. Allowlisted emails auto-approve here too, which heals accounts that
            // were created before this gate existed.
            let accountStatus = String(user.status || "APPROVED").toUpperCase();
            if (isSuperAdminEmail(user.email) && accountStatus !== "APPROVED") {
              await accounts.update(user.id, {
                status: "APPROVED",
                approvedAt: new Date(),
                approvedBy: "allowlist",
              });
              accountStatus = "APPROVED";
            }
            if (accountStatus !== "APPROVED") {
              set.status = STATUS_BY_CODE.forbidden;
              return {
                success: false,
                status: accountStatus,
                message:
                  accountStatus === "REJECTED" ? msg.auth.accountRejected : msg.auth.accountPending,
              };
            }

            // Get user's tenant - prefer PostgreSQL, fallback to Weaviate
            let primaryTenantId = user.tenantId;
            let userRole = user.role || "USER";

            // Super-admin allowlist always holds OWNER — force-promote on login
            // (this is the only path to the Users & Roles management screens)
            if (isSuperAdminEmail(user.email) && userRole !== "OWNER") {
              await accounts.update(user.id, { role: "OWNER" });
              userRole = "OWNER";
            }

            // If no tenantId in PostgreSQL, check Weaviate (for legacy users)
            if (!primaryTenantId) {
              const userTenants = await weaviateService.getUserTenants(user.id);
              primaryTenantId = userTenants[0]?.tenant_id || null;

              // Update user with tenantId from Weaviate if found
              if (primaryTenantId) {
                await accounts.update(user.id, { tenantId: primaryTenantId });
              }
            }

            // Create JWT token. `exp` is mandatory: tokens used to be issued with no
            // expiry at all, so a leaked token stayed valid forever.
            const tokenTtlHoursValue = tokenTtlHours();
            const token = await jwt.sign({
              userId: user.id,
              email: user.email,
              tenantId: primaryTenantId,
              role: userRole,
              exp: Math.floor(Date.now() / 1000) + tokenTtlHoursValue * 3600,
            });

            set.status = SUCCESS_STATUS.ok;
            return {
              success: true,
              access_token: token,
              token_type: "Bearer",
              expires_in: tokenTtlHoursValue * 3600,
              user: {
                id: user.id,
                email: user.email,
                name: user.name,
                tenantId: primaryTenantId,
                role: userRole,
              },
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Login failed";
            logError("[AUTH] Login error:", message);
            set.status = STATUS_BY_CODE.internal;
            return {
              success: false,
              message: msg.auth.loginFailed,
            };
          }
        },
        {
          body: t.Object({
            email: t.String({ format: "email" }),
            password: t.String(),
          }),
        },
      )

      // The session behind the "as a guest" button.
      //
      // A visitor who presses it gets a real session for the deployment's demo
      // account — the account the showcase tenant's ERP configuration is bound
      // to — so the demo answers with the same ERP the founder's does, in the
      // same read-write fashion. The credential never leaves the backend: the
      // browser only ever holds a token, exactly as after a sign-in.
      //
      // A deployment with no demo account answers "not_configured", and the
      // frontend falls back to the token-less guest scope it has always had.
      .post("/auth/guest-session", async ({ jwt, set }) => {
        try {
          const result = await issueGuestSession({
            demoAccountId: () => process.env.GUEST_DEMO_ACCOUNT_ID?.trim() || null,
            findAccount: (id) => accounts.findById(id),
            resolveTenantForUser: (id) => weaviateService.resolveTenantForUser(id),
            showcaseTenantId: () => weaviateService.getShowcaseTenantId(),
            sign: (claims) => jwt.sign(claims),
            ttlSeconds: () => tokenTtlHours() * 3600,
          });

          if (!result.ok) {
            if (result.reason === "not_configured") {
              set.status = STATUS_BY_CODE.not_found;
            } else if (result.reason === "forbidden") {
              set.status = STATUS_BY_CODE.forbidden;
            } else {
              set.status = STATUS_BY_CODE.unavailable;
            }
            return { success: false, reason: result.reason };
          }

          logInfo(`[AUTH] Guest session issued for account ${result.user.id}`);
          set.status = SUCCESS_STATUS.ok;
          return {
            success: true,
            access_token: result.token,
            token_type: "Bearer",
            expires_in: result.expiresIn,
            user: {
              id: result.user.id,
              email: result.user.email,
              name: result.user.name,
              tenantId: result.user.tenantId,
              role: result.user.role,
            },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Guest session failed";
          logError("[AUTH] Guest session error:", message);
          set.status = STATUS_BY_CODE.internal;
          return { success: false, reason: "unavailable" };
        }
      })

      // Is the token this browser carries still a session?
      //
      // The frontend keeps the token in localStorage and restores it on every
      // load, so this is the route that decides whether the workspace is shown
      // at all. It answers from the account row rather than from the token, so a
      // revoked, expired or unapproved session is a refusal here — instead of an
      // app that looks signed in and refuses every read inside it.
      .get("/auth/session", async ({ headers, jwt, set }) => {
        const token = extractToken(headers.authorization);

        const result = await resolveSession(token, {
          // Verified with the app's own secret, so a mounted app and a test
          // that mounts it on its own agree on what a token is. The plugin
          // hands back the claims themselves — `false` when they do not
          // verify — so the payload is what it returns, not a wrapper.
          verify: async (raw) => {
            const verified = await jwt.verify(raw);
            if (!verified) return null;
            return asJwtPayload(verified);
          },
          findAccount: (id) => accounts.findById(id),
        });

        if (!result.ok) {
          set.status = STATUS_BY_CODE.unauthorized;
          return {
            success: false,
            error: result.reason,
            message: "Session is not valid",
          };
        }

        set.status = SUCCESS_STATUS.ok;
        return {
          success: true,
          user: {
            id: result.session.id,
            email: result.session.email,
            name: result.session.name,
            role: result.session.role,
            status: result.session.status,
            tenantId: result.session.tenantId,
          },
        };
      })
  );
}
