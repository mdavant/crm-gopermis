import { NextResponse, type NextRequest } from "next/server";
import { HttpError } from "../../../server/auth";
import { userFromApiToken } from "../../../server/api-tokens";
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
  return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status, headers: extra });
}

export async function POST(req: NextRequest) {
  let user;
  try {
    user = await userFromApiToken(req.headers.get("authorization"));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    const message = e instanceof HttpError ? e.message : "Erreur d'authentification";
    if (!(e instanceof HttpError)) console.error("MCP auth failure", e);
    return rpcError(status, message, -32001, status === 401 ? { "WWW-Authenticate": 'Bearer realm="gopermis-crm"' } : {});
  }

  const text = await req.text();
  if (text.length > MAX_BODY) return rpcError(413, "Requête trop volumineuse");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return rpcError(400, "JSON invalide", -32700);
  }

  if (Array.isArray(body)) {
    if (body.length > 20) return rpcError(400, "Lot limité à 20 messages", -32600);
    const out = (await Promise.all(body.map((m) => handleRpc(m, user)))).filter(Boolean);
    return out.length ? NextResponse.json(out) : new NextResponse(null, { status: 202 });
  }
  const res = await handleRpc(body as Parameters<typeof handleRpc>[0], user);
  if (!res) return new NextResponse(null, { status: 202 });
  return NextResponse.json(res, { headers: { "Cache-Control": "no-store" } });
}

// Pas de flux SSE côté serveur : le client MCP se contente des réponses JSON.
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
