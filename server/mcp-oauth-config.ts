import { createHash, timingSafeEqual } from "node:crypto";

export class OAuthError extends Error {
  constructor(public error: string, message: string, public status = 400) {
    super(message);
  }
}

export const OAUTH_SCOPES = ["crm.read", "crm.write"];

/** Enregistrement explicite du client ChatGPT ; aucun client public arbitraire. */
export function oauthConfig() {
  const originValue = process.env.APP_ORIGIN;
  const clientId = process.env.MCP_OAUTH_CLIENT_ID;
  const clientSecret = process.env.MCP_OAUTH_CLIENT_SECRET;
  const redirects = (process.env.MCP_OAUTH_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const unavailable = () => new OAuthError("temporarily_unavailable", "La connexion ChatGPT n'est pas configurée. Contactez l'administrateur du CRM.", 503);
  if (!originValue || !clientId || clientId.length > 200 || !clientSecret || clientSecret.length < 32 || !redirects.length)
    throw unavailable();
  let origin: URL;
  try {
    origin = new URL(originValue);
    const localHttp = origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if ((!localHttp && origin.protocol !== "https:") || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/")
      throw unavailable();
    for (const value of redirects) {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw unavailable();
    }
  } catch {
    throw unavailable();
  }
  return { origin: origin.origin, resource: `${origin.origin}/api/mcp`, clientId, clientSecret, redirects };
}

export type OAuthConfig = ReturnType<typeof oauthConfig>;
export type AuthorizationRequest = {
  client_id: string;
  redirect_uri: string;
  response_type: "code";
  resource: string;
  code_challenge: string;
  code_challenge_method: "S256";
  scope: string;
  state: string;
};

export function parseScope(value: string): "read" | "write" {
  const scopes = value.split(" ").filter(Boolean);
  if (!scopes.includes("crm.read") || scopes.some((s) => !OAUTH_SCOPES.includes(s)))
    throw new OAuthError("invalid_scope", "Accès demandé invalide : crm.read est requis.");
  return scopes.includes("crm.write") ? "write" : "read";
}

export const scopeText = (scope: "read" | "write") => scope === "write" ? "crm.read crm.write" : "crm.read";
export const hashSecret = (value: string) => createHash("sha256").update(value).digest("hex");
export const secretsEqual = (a: string, b: string) => timingSafeEqual(Buffer.from(hashSecret(a), "hex"), Buffer.from(hashSecret(b), "hex"));

export function one(params: URLSearchParams, name: string, fallback = ""): string {
  if (params.getAll(name).length > 1) throw new OAuthError("invalid_request", `Paramètre répété : ${name}`);
  return params.get(name) ?? fallback;
}

/** Vérifier le client et l'URI exacte avant tout renvoi vers un autre site. */
export function authorizationRequest(params: URLSearchParams, config = oauthConfig()): AuthorizationRequest {
  const client_id = one(params, "client_id");
  const redirect_uri = one(params, "redirect_uri");
  if (client_id !== config.clientId || !config.redirects.includes(redirect_uri))
    throw new OAuthError("invalid_request", "Client ou adresse de retour non autorisé.");
  if (one(params, "response_type") !== "code") throw new OAuthError("unsupported_response_type", "Seul le code d'autorisation est accepté.");
  const code_challenge = one(params, "code_challenge");
  if (one(params, "code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(code_challenge))
    throw new OAuthError("invalid_request", "Une preuve PKCE S256 est requise.");
  const resource = one(params, "resource", config.resource);
  if (resource !== config.resource) throw new OAuthError("invalid_target", "Ressource MCP non autorisée.");
  const scope = scopeText(parseScope(one(params, "scope", "crm.read")));
  const state = one(params, "state");
  if (state.length > 2048) throw new OAuthError("invalid_request", "État de connexion trop long.");
  return { client_id, redirect_uri, response_type: "code", resource, code_challenge, code_challenge_method: "S256", scope, state };
}

export function authenticateOAuthClient(request: Request, body: URLSearchParams, config = oauthConfig()) {
  const authorization = request.headers.get("authorization");
  let id = one(body, "client_id"), secret = one(body, "client_secret");
  if (authorization) {
    if (!/^Basic [A-Za-z0-9+/]+=*$/i.test(authorization) || secret)
      throw new OAuthError("invalid_client", "Authentification du client invalide.", 401);
    try {
      const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const split = decoded.indexOf(":");
      if (split < 0) throw new Error();
      const basicId = decodeURIComponent(decoded.slice(0, split).replace(/\+/g, " "));
      if (id && id !== basicId) throw new Error();
      id = basicId;
      secret = decodeURIComponent(decoded.slice(split + 1).replace(/\+/g, " "));
    } catch {
      throw new OAuthError("invalid_client", "Authentification du client invalide.", 401);
    }
  }
  if (!secretsEqual(id, config.clientId) || !secretsEqual(secret, config.clientSecret))
    throw new OAuthError("invalid_client", "Authentification du client invalide.", 401);
}

export function verifyPkce(verifier: string, challenge: string) {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
    secretsEqual(createHash("sha256").update(verifier).digest("base64url"), challenge);
}

export function authorizationMetadata(config = oauthConfig()) {
  return {
    issuer: config.origin,
    authorization_endpoint: `${config.origin}/mcp/authorize`,
    token_endpoint: `${config.origin}/api/mcp/oauth/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: OAUTH_SCOPES,
  };
}

export function resourceMetadata(config = oauthConfig()) {
  return { resource: config.resource, authorization_servers: [config.origin], scopes_supported: OAUTH_SCOPES, bearer_methods_supported: ["header"], resource_name: "GoPermis CRM" };
}
