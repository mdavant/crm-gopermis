import { resourceMetadata } from "../../../server/mcp-oauth-config";
import { oauthFailure, oauthResponse } from "../../../server/mcp-http";
export const dynamic = "force-dynamic";
export function GET() {
  try { return oauthResponse(resourceMetadata()); }
  catch (error) { return oauthFailure(error); }
}
