import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { isMysqlMode, mysqlQuery } from "./mysql.mjs";
import { HttpError, digest, mysqlUserWithPermissions, type AuthenticatedUser } from "./auth";

/** Préfixe des jetons personnels : repérable dans un fichier de configuration ou un scanner de secrets. */
export const TOKEN_PREFIX = "gpk_";
export type TokenScope = "read" | "write";
export type ApiTokenUser = AuthenticatedUser & { tokenScope: TokenScope; tokenId: string; tokenProvider?: "chatgpt" };

function requireMysql() {
  if (!isMysqlMode()) throw new HttpError(501, "Les jetons d'accès nécessitent la base MySQL.");
}

const createInput = z.object({
  name: z.string().trim().min(1).max(100),
  scope: z.enum(["read", "write"]).default("read"),
  expiresInDays: z.number().int().min(1).max(3650).nullable().default(365),
});

/** Crée un jeton pour l'utilisateur connecté. La valeur n'est renvoyée qu'une seule fois. */
export async function createApiToken(user: AuthenticatedUser, raw: unknown) {
  requireMysql();
  const x = createInput.parse(raw);
  const active = (await mysqlQuery(
    "SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL",
    [user.id],
  )) as { n: number }[];
  if (Number(active[0]?.n ?? 0) >= 20) throw new HttpError(422, "20 jetons actifs maximum : révoquez-en un.");
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const id = randomUUID();
  const expires = x.expiresInDays ? new Date(Date.now() + x.expiresInDays * 86400000) : null;
  await mysqlQuery(
    "INSERT INTO api_tokens (id, user_id, name, token_hash, token_hint, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, user.id, x.name, digest(token), token.slice(-4), x.scope, expires],
  );
  await mysqlQuery(
    "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'api_token.created', 'user', ?, ?)",
    [randomUUID(), user.id, user.id, JSON.stringify({ tokenId: id, name: x.name, scope: x.scope })],
  );
  return { id, token, name: x.name, scope: x.scope, expires_at: expires };
}

export async function listApiTokens(user: AuthenticatedUser) {
  requireMysql();
  return mysqlQuery(
    `SELECT t.id, t.name, t.token_hint, t.scope, t.created_at,
            COALESCE(g.expires_at, t.expires_at) AS expires_at, t.last_used_at, t.revoked_at,
            CASE WHEN g.token_id IS NULL THEN 'personal' ELSE 'oauth' END AS connection_type
     FROM api_tokens t LEFT JOIN mcp_oauth_grants g ON g.token_id = t.id
     WHERE t.user_id = ? ORDER BY t.revoked_at IS NULL DESC, t.created_at DESC LIMIT 100`,
    [user.id],
  );
}

export async function revokeApiToken(user: AuthenticatedUser, raw: unknown) {
  requireMysql();
  const { id } = z.object({ id: z.uuid() }).parse(raw);
  const res = (await mysqlQuery(
    "UPDATE api_tokens SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    [id, user.id],
  )) as unknown as { affectedRows?: number };
  if (!res.affectedRows) throw new HttpError(404, "Jeton introuvable ou déjà révoqué");
  await mysqlQuery(
    "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'api_token.revoked', 'user', ?, ?)",
    [randomUUID(), user.id, user.id, JSON.stringify({ tokenId: id })],
  );
  return { ok: true };
}

/** Authentifie une requête portant `Authorization: Bearer gpk_…`. Le jeton agit avec les droits de son propriétaire. */
export async function userFromApiToken(authorization: string | null): Promise<ApiTokenUser> {
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token || !token.startsWith(TOKEN_PREFIX))
    throw new HttpError(401, "Jeton d'accès manquant. Créez-en un dans Profil → Connexion Claude Code.", "AUTH_REQUIRED");
  return loadApiTokenUser(token);
}

/** Chargement commun, après validation du type de jeton par son authentificateur. */
export async function loadApiTokenUser(token: string): Promise<ApiTokenUser> {
  requireMysql();
  const rows = (await mysqlQuery(
    `SELECT t.id AS token_id, t.scope, u.id, u.first_name, u.last_name, u.name, u.email, u.role, u.must_change_password
     FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.revoked_at IS NULL
       AND (t.expires_at IS NULL OR t.expires_at > UTC_TIMESTAMP(3)) AND u.is_active = 1
     LIMIT 1`,
    [digest(token)],
  )) as Record<string, unknown>[];
  const row = rows[0];
  if (!row) throw new HttpError(401, "Jeton d'accès invalide, expiré ou révoqué.", "AUTH_REQUIRED");
  const user = await mysqlUserWithPermissions(row);
  if (user.mustChangePassword)
    throw new HttpError(403, "Définissez votre nouveau mot de passe dans le CRM avant d'utiliser ce jeton.", "PASSWORD_CHANGE_REQUIRED");
  void mysqlQuery(
    "UPDATE api_tokens SET last_used_at = UTC_TIMESTAMP(3) WHERE id = ? AND (last_used_at IS NULL OR last_used_at < UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE)",
    [row.token_id],
  ).catch(() => {});
  return { ...user, tokenScope: row.scope === "write" ? "write" : "read", tokenId: String(row.token_id) };
}
