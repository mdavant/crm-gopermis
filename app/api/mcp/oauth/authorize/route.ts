import { requireUser, HttpError } from "../../../../../server/auth";
import { oauthConfig, OAuthError } from "../../../../../server/mcp-oauth-config";
import { authorizeOAuth } from "../../../../../server/mcp-oauth";
import { boundedBody, oauthResponse, oauthFailure } from "../../../../../server/mcp-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    if (request.headers.get("origin") !== oauthConfig().origin)
      throw new HttpError(403, "Origine de connexion refusée.");
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/x-www-form-urlencoded")
      throw new OAuthError("invalid_request", "Utilisez application/x-www-form-urlencoded.");
    const params = new URLSearchParams(await boundedBody(request, 16384));
    return oauthResponse(await authorizeOAuth(params, await requireUser()));
  } catch (error) { return oauthFailure(error); }
}
