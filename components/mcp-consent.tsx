"use client";
import { useState } from "react";
import { useApp } from "./app-context";
import { AuthGate } from "./auth-gate";
import { ForcePasswordChange } from "./force-password";
import type { AuthorizationRequest } from "../server/mcp-oauth-config";

export function McpConsent({ request }: { request: AuthorizationRequest }) {
  const { user, loading, refreshUser } = useApp();
  const [write, setWrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (loading) return <p role="status">Chargement de votre compte…</p>;
  if (!user) return <AuthGate onAuthenticated={() => void refreshUser()} />;
  if (user.mustChangePassword) return <ForcePasswordChange user={user} onDone={() => void refreshUser()} />;

  async function decide(decision: "allow" | "deny") {
    setBusy(true);
    setError("");
    try {
      const body = new URLSearchParams({ ...request, decision, granted_scope: write ? "crm.read crm.write" : "crm.read" });
      const response = await fetch("/api/mcp/oauth/authorize", { method: "POST", body, credentials: "same-origin" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error_description ?? "Connexion impossible.");
      window.location.assign(result.redirect);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return <main className="profileCard" style={{ maxWidth: 560, margin: "48px auto", padding: 32 }}>
    <h1>Connecter ChatGPT à GoPermis</h1>
    <p>Compte utilisé : <strong>{user.name}</strong> ({user.email}).</p>
    <p>ChatGPT pourra consulter les élèves, leurs dossiers et le planning, dans la limite de vos droits dans le CRM.</p>
    {request.scope.split(" ").includes("crm.write") && <label style={{ display: "flex", gap: 12, margin: "24px 0" }}>
      <input type="checkbox" checked={write} disabled={busy} onChange={(e) => setWrite(e.target.checked)} />
      <span>Autoriser aussi les modifications : créer et modifier les élèves, ajouter des notes, planifier, annuler ou valider des séances.</span>
    </label>}
    <p className="helperText">Accès valable 30 jours, révocable à tout moment dans Profil → Connexions IA (MCP). Votre connexion Claude reste indépendante.</p>
    <p className="helperText">Après votre choix, retour vers {new URL(request.redirect_uri).hostname}.</p>
    {error && <p role="alert" className="mcpError">{error}</p>}
    <div className="formActionsRow" style={{ marginTop: 24 }}>
      <button className="btnSecondary" disabled={busy} onClick={() => void decide("deny")}>Refuser</button>
      <button className="btnPrimary" disabled={busy} onClick={() => void decide("allow")}>
        {busy ? "Connexion…" : write ? "Autoriser la lecture et les modifications" : "Autoriser la lecture seule"}
      </button>
    </div>
  </main>;
}
