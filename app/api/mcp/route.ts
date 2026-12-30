import { NextResponse, type NextRequest } from "next/server";
import { HttpError } from "../../../server/auth";
import { userFromMcpToken } from "../../../server/mcp-oauth";
import { oauthConfig } from "../../../server/mcp-oauth-config";
import { boundedBody } from "../../../server/mcp-http";
import { handleRpc } from "../../../server/mcp";

/**
 * Point d'entrée MCP (transport Streamable HTTP, sans session, réponses JSON).
 * Connexion depuis Claude Code :
 *   claude mcp add --transport http gopermis https://<domaine>/api/mcp --header "Authorization: Bearer gpk_…"
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 256_000;

function rpcError(status: number, message: string, code = -32000, extra: Record<string, string> = {}) {
  return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status, headers: { "Cache-Control": "no-store", ...extra } });
}

function challenge() {
  try {
    return `Bearer resource_metadata="${oauthConfig().origin}/.well-known/oauth-protected-resource/api/mcp"`;
  } catch {
    // Sans configuration OAuth, la connexion Claude reste disponible.
    return 'Bearer realm="gopermis-crm"';
  }
}

async function authenticate(req: NextRequest) {
  try {
    const origin = req.headers.get("origin");
    const expectedOrigin = process.env.APP_ORIGIN || new URL(req.url).origin;
    if (origin && origin !== expectedOrigin && origin !== "https://chatgpt.com")
      throw new HttpError(403, "Origine MCP refusée.");
    return await userFromMcpToken(req.headers.get("authorization"));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    const message = e instanceof HttpError ? e.message : "Erreur d'authentification";
    if (!(e instanceof HttpError)) console.error("MCP auth failure", e);
    return rpcError(status, message, -32001, status === 401 ? { "WWW-Authenticate": challenge() } : {});
  }
}

export async function POST(req: NextRequest) {
  const user = await authenticate(req);
  if (user instanceof NextResponse) return user;
  let body: unknown;
  try {
    body = JSON.parse(await boundedBody(req, MAX_BODY));
  } catch (error) {
    if (error instanceof HttpError) return rpcError(error.status, error.message);
    return rpcError(400, "JSON invalide", -32700);
  }

  if (Array.isArray(body)) {
    if (!body.length || body.length > 20) return rpcError(400, "Lot attendu de 1 à 20 messages", -32600);
    const out = (await Promise.all(body.map((m) => handleRpc(m, user)))).filter(Boolean);
    return out.length ? NextResponse.json(out, { headers: { "Cache-Control": "no-store" } }) : new NextResponse(null, { status: 202 });
  }
  const res = await handleRpc(body as Parameters<typeof handleRpc>[0], user);
  if (!res) return new NextResponse(null, { status: 202 });
  return NextResponse.json(res, { headers: { "Cache-Control": "no-store" } });
}

// Pas de flux SSE côté serveur : le client MCP se contente des réponses JSON.
export async function GET(req: NextRequest) {
  const user = await authenticate(req);
  if (user instanceof NextResponse) return user;
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
