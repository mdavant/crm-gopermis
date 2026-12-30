import { authorizationMetadata } from "../../../server/mcp-oauth-config";
import { oauthFailure, oauthResponse } from "../../../server/mcp-http";
export const dynamic = "force-dynamic";
export function GET() {
  try { return oauthResponse(authorizationMetadata()); }
  catch (error) { return oauthFailure(error); }
}
