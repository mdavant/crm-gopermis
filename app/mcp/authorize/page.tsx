import { authorizationRequest, OAuthError } from "../../../server/mcp-oauth-config";
import { McpConsent } from "../../../components/mcp-consent";
import Link from "next/link";

export const dynamic = "force-dynamic";
export const metadata = { title: "Connecter ChatGPT — GoPermis", robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) params.append(key, item);
  }
  try {
    return <McpConsent request={authorizationRequest(params)} />;
  } catch (error) {
    return <main className="profileCard" style={{ maxWidth: 560, margin: "48px auto", padding: 32 }}>
      <h1>Connexion ChatGPT indisponible</h1>
      <p role="alert">{error instanceof OAuthError ? error.message : "Demande de connexion invalide."}</p>
      <Link href="/">Retour au CRM</Link>
    </main>;
  }
}
