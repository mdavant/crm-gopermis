import { authenticateOAuthClient, oauthConfig, OAuthError, one } from "../../../../../server/mcp-oauth-config";
import { exchangeOAuthCode, refreshOAuthToken } from "../../../../../server/mcp-oauth";
import { boundedBody, oauthResponse, oauthFailure } from "../../../../../server/mcp-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/x-www-form-urlencoded")
      throw new OAuthError("invalid_request", "Utilisez application/x-www-form-urlencoded.");
    const body = new URLSearchParams(await boundedBody(request, 16384));
    const config = oauthConfig();
    authenticateOAuthClient(request, body, config);
    switch (one(body, "grant_type")) {
      case "authorization_code": return oauthResponse(await exchangeOAuthCode(body, config));
      case "refresh_token": return oauthResponse(await refreshOAuthToken(body, config));
      default: throw new OAuthError("unsupported_grant_type", "Type d'autorisation non pris en charge.");
    }
  } catch (error) { return oauthFailure(error); }
}
