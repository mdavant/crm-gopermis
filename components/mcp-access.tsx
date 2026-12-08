"use client";
import React, { useCallback, useEffect, useState } from "react";
import { Bot, Copy, Check, KeyRound, Trash2, Eye, PencilLine, AlertTriangle } from "lucide-react";
import { api } from "../lib/api-types";

type Token = {
  id: string;
  name: string;
  token_hint: string;
  scope: "read" | "write";
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  connection_type: "personal" | "oauth";
};
type Created = { id: string; token: string; name: string; scope: "read" | "write" };

const fmt = (v: string | null) =>
  v ? new Date(v).toLocaleString("fr-FR", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

function CopyButton({ text, label = "Copier" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btnSecondary mcpCopy"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1800);
        });
      }}
    >
      {done ? <Check size={15} /> : <Copy size={15} />} {done ? "Copié" : label}
    </button>
  );
}

/** Profil → ChatGPT (OAuth) et jetons personnels Claude, révocables séparément. */
export function McpAccess() {
  const [tokens, setTokens] = useState<Token[]>([]);
  const [name, setName] = useState("Claude Code");
  const [scope, setScope] = useState<"read" | "write">("read");
  const [days, setDays] = useState<string>("365");
  const [created, setCreated] = useState<Created | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [chatGptReady, setChatGptReady] = useState<boolean | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const endpoint = `${origin}/api/mcp`;

  const load = useCallback(() => {
    api<Token[]>("me/api-tokens")
      .then(setTokens)
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    let active = true;
    fetch("/.well-known/oauth-authorization-server")
      .then((r) => { if (active) setChatGptReady(r.ok); })
      .catch(() => { if (active) setChatGptReady(false); });
    return () => { active = false; };
  }, []);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api<Created>("me/api-tokens", { name, scope, expiresInDays: days === "never" ? null : Number(days) });
      setCreated(r);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (t: Token) => {
    if (!window.confirm(`Révoquer le jeton « ${t.name} » ? Les outils qui l'utilisent perdront l'accès immédiatement.`)) return;
    try {
      await api("me/api-tokens/revoke", { id: t.id });
      if (created?.id === t.id) setCreated(null);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const command = created
    ? `claude mcp add --transport http --scope user gopermis ${endpoint} --header "Authorization: Bearer ${created.token}"`
    : "";
  const active = tokens.filter((t) => !t.revoked_at);
  const old = tokens.filter((t) => t.revoked_at);

  return (
    <div className="profileCard mcpCard">
      <h3 className="sectionSubHeading">
        <Bot size={16} /> Connexions IA (MCP)
      </h3>
      <h4>ChatGPT</h4>
      <p className="helperText">
        Ajoutez une app dans ChatGPT avec cette URL et l’authentification OAuth, puis connectez-vous au CRM.
        Vous choisirez les droits à accorder. L’accès ChatGPT et les jetons Claude se révoquent séparément.
      </p>
      <div className="mcpCode">
        <code>{endpoint}</code>
        <CopyButton text={endpoint} label="Copier l’URL ChatGPT" />
      </div>
      <p className="helperText">
        {chatGptReady === null ? "Vérification de la connexion ChatGPT…" : chatGptReady
          ? "Connexion OAuth disponible. Demandez à l’administrateur les identifiants de l’app à renseigner dans ChatGPT."
          : "Connexion ChatGPT à configurer par l’administrateur. La connexion Claude ci-dessous reste disponible."}
      </p>
      <h4>Claude Code</h4>
      <p className="helperText">
        Reliez le CRM à Claude Code pour consulter et gérer le planning, les élèves et leurs séances en langage naturel
        (« planifie Hayet jeudi à 10 h avec Karim », « qui a cours demain ? »). Claude agit avec <strong>vos</strong> droits ; un
        jeton en lecture seule ne peut rien modifier.
      </p>

      {error && <p className="mcpError">{error}</p>}

      {created ? (
        <div className="mcpCreated">
          <p className="mcpWarn">
            <AlertTriangle size={15} /> Copiez ce jeton maintenant : il ne sera plus jamais affiché. Ne le partagez pas, ne le
            collez pas dans une conversation.
          </p>
          <span className="infoLabel">1. Dans un terminal, lancez :</span>
          <div className="mcpCode">
            <code>{command}</code>
            <CopyButton text={command} label="Copier la commande" />
          </div>
          <span className="infoLabel">2. Dans Claude Code, tapez /mcp : « gopermis » doit apparaître comme connecté.</span>
          <details className="mcpDetails">
            <summary>Autre outil compatible MCP (URL + en-tête)</summary>
            <div className="mcpCode">
              <code>{endpoint}</code>
              <CopyButton text={endpoint} label="URL" />
            </div>
            <div className="mcpCode">
              <code>Authorization: Bearer {created.token}</code>
              <CopyButton text={`Bearer ${created.token}`} label="En-tête" />
            </div>
          </details>
          <button type="button" className="btnSecondary" onClick={() => setCreated(null)}>
            J&apos;ai copié le jeton
          </button>
        </div>
      ) : (
        <form className="mcpForm" onSubmit={create}>
          <label className="profileInputLabel">
            Nom du jeton
            <input className="profileTextInput" value={name} maxLength={100} required onChange={(e) => setName(e.target.value)} placeholder="ex. Claude Code – PC bureau" />
          </label>
          <div className="mcpScope" role="radiogroup" aria-label="Accès">
            <button type="button" role="radio" aria-checked={scope === "read"} className={scope === "read" ? "active" : ""} onClick={() => setScope("read")}>
              <Eye size={16} />
              <span>
                <strong>Lecture seule</strong>
                <small>Consulter planning, élèves, statistiques</small>
              </span>
            </button>
            <button type="button" role="radio" aria-checked={scope === "write"} className={scope === "write" ? "active" : ""} onClick={() => setScope("write")}>
              <PencilLine size={16} />
              <span>
                <strong>Lecture et écriture</strong>
                <small>Aussi planifier, annuler, créer des élèves…</small>
              </span>
            </button>
          </div>
          <label className="profileInputLabel">
            Validité
            <select className="profileTextInput" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="30">30 jours</option>
              <option value="90">90 jours</option>
              <option value="365">1 an</option>
              <option value="never">Sans expiration</option>
            </select>
          </label>
          <div className="formActionsRow">
            <button type="submit" className="btnPrimary" disabled={busy || !name.trim()}>
              <KeyRound size={16} /> {busy ? "Création…" : "Créer un jeton"}
            </button>
          </div>
        </form>
      )}

      {active.length > 0 && (
        <div className="mcpList">
          <span className="infoLabel">Jetons actifs</span>
          {active.map((t) => (
            <div key={t.id} className="mcpToken">
              <div className="mcpTokenMain">
                <strong>{t.name}</strong>
                <span>
                  {t.connection_type === "oauth" ? "ChatGPT · OAuth" : `gpk_…${t.token_hint}`} · {t.scope === "write" ? "lecture et écriture" : "lecture seule"} · expire : {t.expires_at ? new Date(t.expires_at).toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "numeric" }) : "jamais"}
                </span>
                <span>Dernière utilisation : {t.last_used_at ? fmt(t.last_used_at) : "jamais"}</span>
              </div>
              <button type="button" className="btnIconTiny" title="Révoquer" aria-label={`Révoquer ${t.name}`} onClick={() => void revoke(t)}>
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      )}
      {old.length > 0 && (
        <p className="infoLabel mcpRevoked">
          {old.length} jeton{old.length > 1 ? "s" : ""} révoqué{old.length > 1 ? "s" : ""}.
        </p>
      )}
    </div>
  );
}
