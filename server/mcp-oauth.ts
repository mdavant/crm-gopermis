import { randomBytes, randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { isMysqlMode, mysqlQuery, mysqlTransaction } from "./mysql.mjs";
import { HttpError, type AuthenticatedUser } from "./auth";
import { loadApiTokenUser, userFromApiToken } from "./api-tokens";
import {
  OAuthError, authorizationRequest, hashSecret, oauthConfig, one, parseScope, scopeText, verifyPkce,
  type AuthorizationRequest, type OAuthConfig,
} from "./mcp-oauth-config";

const ACCESS_SECONDS = 3600;
const GRANT_MS = 30 * 86400000;
type SqlValue = string | number | Date | null;
type Row = Record<string, SqlValue>;
const randomToken = (prefix: string) => prefix + randomBytes(32).toString("base64url");
const invalidGrant = () => new OAuthError("invalid_grant", "Autorisation invalide, expirée ou révoquée. Reconnectez le CRM.");
const expired = (date: unknown) => !(new Date(date as string | Date).getTime() > Date.now());

function requireMysql() {
  if (!isMysqlMode()) throw new OAuthError("temporarily_unavailable", "La connexion MCP nécessite la base MySQL du CRM.", 503);
}

async function rows(conn: PoolConnection, sql: string, params: SqlValue[] = []) {
  const [result] = await conn.execute(sql, params);
  return result as Row[];
}

async function audit(conn: PoolConnection, userId: string, action: string, tokenId: string) {
  await conn.execute(
    "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, 'user', ?, ?)",
    [randomUUID(), userId, action, userId, JSON.stringify({ tokenId, client: "ChatGPT" })],
  );
}

function redirectResult(request: AuthorizationRequest, values: Record<string, string>) {
  const url = new URL(request.redirect_uri);
  // Ne jamais réutiliser un code ou une erreur provenant de l'URI enregistrée.
  for (const key of ["code", "error", "state"]) url.searchParams.delete(key);
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  if (request.state) url.searchParams.set("state", request.state);
  return { redirect: url.href };
}

/** Consentement explicite depuis une session CRM et un POST de même origine. */
export async function authorizeOAuth(params: URLSearchParams, user: AuthenticatedUser) {
  requireMysql();
  const request = authorizationRequest(params);
  const decision = one(params, "decision");
  if (decision === "deny") return redirectResult(request, { error: "access_denied" });
  if (decision !== "allow") throw new OAuthError("invalid_request", "Votre accord est requis.");
  const scope = parseScope(one(params, "granted_scope", "crm.read"));
  if (scope === "write" && parseScope(request.scope) !== "write")
    throw new OAuthError("invalid_scope", "L'accès demandé est limité à la lecture.");
  const code = randomToken("goc_");
  await mysqlTransaction(async (conn) => {
    // Sérialiser les demandes d'un compte et borner les autorisations en attente.
    const accounts = await rows(conn, "SELECT id FROM users WHERE id = ? AND is_active = 1 AND must_change_password = 0 FOR UPDATE", [user.id]);
    if (!accounts.length) throw invalidGrant();
    await conn.execute("DELETE FROM mcp_oauth_codes WHERE expires_at <= UTC_TIMESTAMP(3)");
    const count = await rows(conn, "SELECT COUNT(*) AS n FROM mcp_oauth_codes WHERE user_id = ?", [user.id]);
    if (Number(count[0].n) >= 20) throw new OAuthError("temporarily_unavailable", "Trop de connexions en attente. Réessayez dans cinq minutes.", 429);
    await conn.execute(
      "INSERT INTO mcp_oauth_codes (code_hash, user_id, client_id, redirect_uri, resource, code_challenge, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [hashSecret(code), user.id, request.client_id, request.redirect_uri, request.resource, request.code_challenge, scope, new Date(Date.now() + 300000)],
    );
  });
  return redirectResult(request, { code });
}

function tokenResult(access: string, refresh: string, scope: "read" | "write") {
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: scopeText(scope) };
}

export async function exchangeOAuthCode(body: URLSearchParams, config: OAuthConfig) {
  requireMysql();
  const code = one(body, "code");
  const redirect = one(body, "redirect_uri");
  const verifier = one(body, "code_verifier");
  const resource = one(body, "resource", config.resource);
  if (!/^goc_[A-Za-z0-9_-]{43}$/.test(code)) throw invalidGrant();
  return mysqlTransaction(async (conn) => {
    const [grant] = await rows(conn, "SELECT * FROM mcp_oauth_codes WHERE code_hash = ? FOR UPDATE", [hashSecret(code)]);
    if (!grant || expired(grant.expires_at) || grant.client_id !== config.clientId || grant.redirect_uri !== redirect ||
        grant.resource !== resource || resource !== config.resource || !verifyPkce(verifier, String(grant.code_challenge))) throw invalidGrant();
    const [account] = await rows(conn, "SELECT id FROM users WHERE id = ? AND is_active = 1 AND must_change_password = 0 FOR UPDATE", [grant.user_id]);
    if (!account) throw invalidGrant();
    const [count] = await rows(conn, "SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL", [grant.user_id]);
    if (Number(count.n) >= 20) throw new OAuthError("invalid_grant", "Révoquez un ancien accès dans Profil : 20 connexions maximum.");
    const id = randomUUID(), access = randomToken("gpo_"), refresh = randomToken("gpr_");
    const scope = grant.scope === "write" ? "write" : "read";
    await conn.execute("DELETE FROM mcp_oauth_codes WHERE code_hash = ?", [hashSecret(code)]);
    await conn.execute(
      "INSERT INTO api_tokens (id, user_id, name, token_hash, token_hint, scope, expires_at) VALUES (?, ?, 'ChatGPT (OAuth)', ?, ?, ?, ?)",
      [id, grant.user_id, hashSecret(access), access.slice(-4), scope, new Date(Date.now() + ACCESS_SECONDS * 1000)],
    );
    await conn.execute("INSERT INTO mcp_oauth_grants (token_id, client_id, resource, expires_at) VALUES (?, ?, ?, ?)",
      [id, config.clientId, config.resource, new Date(Date.now() + GRANT_MS)]);
    await conn.execute("INSERT INTO mcp_oauth_refresh_tokens (token_hash, token_id) VALUES (?, ?)", [hashSecret(refresh), id]);
    await audit(conn, String(grant.user_id), "oauth.connected", id);
    return tokenResult(access, refresh, scope);
  });
}

export async function refreshOAuthToken(body: URLSearchParams, config: OAuthConfig) {
  requireMysql();
  const refresh = one(body, "refresh_token");
  const resource = one(body, "resource", config.resource);
  const requestedScope = one(body, "scope");
  if (!/^gpr_[A-Za-z0-9_-]{43}$/.test(refresh)) throw invalidGrant();
  const result = await mysqlTransaction(async (conn) => {
    const [grant] = await rows(conn,
      `SELECT r.used_at, g.token_id, g.client_id, g.resource, g.expires_at AS grant_expires_at,
              t.user_id, t.scope, t.revoked_at, u.is_active, u.must_change_password
       FROM mcp_oauth_refresh_tokens r JOIN mcp_oauth_grants g ON g.token_id = r.token_id
       JOIN api_tokens t ON t.id = g.token_id JOIN users u ON u.id = t.user_id
       WHERE r.token_hash = ? FOR UPDATE`, [hashSecret(refresh)]);
    if (!grant || grant.client_id !== config.clientId || grant.resource !== resource || resource !== config.resource ||
        grant.revoked_at || expired(grant.grant_expires_at) || !Number(grant.is_active) || Number(grant.must_change_password)) throw invalidGrant();
    if (grant.used_at) {
      // Valider la révocation avant de retourner invalid_grant (pas de rollback).
      await conn.execute("UPDATE api_tokens SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?", [grant.token_id]);
      await audit(conn, String(grant.user_id), "oauth.refresh_reuse", String(grant.token_id));
      return null;
    }
    const currentScope = grant.scope === "write" ? "write" : "read";
    const scope = requestedScope ? parseScope(requestedScope) : currentScope;
    if (scope === "write" && currentScope !== "write") throw new OAuthError("invalid_scope", "L'accès ne peut pas être élargi sans votre accord.");
    const access = randomToken("gpo_"), nextRefresh = randomToken("gpr_");
    const expiresAt = new Date(Math.min(Date.now() + ACCESS_SECONDS * 1000, new Date(grant.grant_expires_at as Date).getTime()));
    await conn.execute("UPDATE mcp_oauth_refresh_tokens SET used_at = UTC_TIMESTAMP(3) WHERE token_hash = ?", [hashSecret(refresh)]);
    await conn.execute("INSERT INTO mcp_oauth_refresh_tokens (token_hash, token_id) VALUES (?, ?)", [hashSecret(nextRefresh), grant.token_id]);
    await conn.execute("UPDATE api_tokens SET token_hash = ?, token_hint = ?, scope = ?, expires_at = ? WHERE id = ?",
      [hashSecret(access), access.slice(-4), scope, expiresAt, grant.token_id]);
    return { ...tokenResult(access, nextRefresh, scope), expires_in: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)) };
  });
  if (!result) throw invalidGrant();
  return result;
}

/** Les jetons gpk_ Claude gardent exactement leur authentificateur existant. */
export async function userFromMcpToken(authorization: string | null) {
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token?.startsWith("gpo_")) return userFromApiToken(authorization);
  const config = oauthConfig();
  requireMysql();
  const grants = await mysqlQuery<Row[]>(
    `SELECT g.client_id, g.resource FROM mcp_oauth_grants g JOIN api_tokens t ON t.id = g.token_id
     WHERE t.token_hash = ? AND g.expires_at > UTC_TIMESTAMP(3) LIMIT 1`, [hashSecret(token)]);
  if (!grants[0] || grants[0].client_id !== config.clientId || grants[0].resource !== config.resource)
    throw new HttpError(401, "Connexion ChatGPT invalide ou expirée.", "AUTH_REQUIRED");
  return { ...await loadApiTokenUser(token), tokenProvider: "chatgpt" as const };
}
