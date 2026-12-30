import { NextResponse } from "next/server";
import { HttpError } from "./auth";
import { OAuthError } from "./mcp-oauth-config";

/** Limiter le flux avant de charger le JSON ou les paramètres en mémoire. */
export async function boundedBody(request: Request, limit: number) {
  if (Number(request.headers.get("content-length")) > limit) throw new HttpError(413, "Requête trop volumineuse");
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new HttpError(413, "Requête trop volumineuse");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function oauthResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers } });
}

export function oauthFailure(error: unknown) {
  if (error instanceof OAuthError)
    return oauthResponse({ error: error.error, error_description: error.message }, error.status,
      error.status === 401 ? { "WWW-Authenticate": 'Basic realm="gopermis-oauth"' } : {});
  if (error instanceof HttpError)
    return oauthResponse({ error: "invalid_request", error_description: error.message }, error.status);
  // Ne pas journaliser une requête SQL ou un corps susceptible de contenir des codes/jetons.
  console.error("MCP OAuth: échec interne");
  return oauthResponse({ error: "server_error", error_description: "Connexion impossible. Réessayez." }, 500);
}
