"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  IdCard,
  Car,
  FileText,
  Upload,
  RefreshCw,
  Trash2,
  Eye,
  Download,
  X,
  CheckCircle2,
  AlertCircle,
  FileSignature,
  ShieldCheck,
  History,
  Loader2,
  ExternalLink,
  Plus,
} from "lucide-react";
import { api, type Booking, type Detail } from "../lib/api-types";
import { previewToken } from "../lib/session";
import { FileTypeIcon } from "./file-icons";
import { useIsMobile } from "../lib/use-mobile";

type FileType = "id_card" | "companion_license" | "other";
type ClientFile = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  docType: FileType;
  guessed: boolean;
  createdAt: string;
  uploadedBy: string | null;
  replacedAt: string | null;
  url: string;
  imported: boolean;
};
type GeneratedDoc = {
  id: string;
  kind: "rental" | "insurance";
  url: string | null;
  fileName: string | null;
  signatureDate: string;
  vehicleLabel: string | null;
  createdAt: string;
  createdBy: string | null;
};
type Viewable = { name: string; url: string; mimeType: string };

const SLOTS: { type: FileType; label: string; hint: string; icon: React.ComponentType<{ size?: number }> }[] = [
  { type: "id_card", label: "Pièce d'identité", hint: "Carte d'identité, passeport ou titre de séjour — recto et verso", icon: IdCard },
  { type: "companion_license", label: "Permis de l'accompagnateur", hint: "Si l'élève conduit avec un accompagnateur personnel", icon: Car },
  { type: "other", label: "Autres pièces", hint: "Justificatif de domicile, ASSR, photo, documents divers…", icon: FileText },
];
const TYPE_LABEL: Record<FileType, string> = {
  id_card: "Pièce d'identité",
  companion_license: "Permis de l'accompagnateur",
  other: "Autre pièce",
};

const fmtSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1024 / 1024).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} Mo`);
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
export const isImage = (f: { mimeType: string; name: string }) => /^image\/(jpe?g|png|webp|gif)$/i.test(f.mimeType) || /\.(jpe?g|png|webp|gif)$/i.test(f.name);
export const isPdf = (f: { mimeType: string; name: string }) => f.mimeType === "application/pdf" || /\.pdf$/i.test(f.name);

/** Photos de téléphone : réduites (≈ 2400 px, JPEG) pour un envoi rapide. */
export async function shrinkImage(file: File): Promise<File> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 2.5 * 1024 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.(png|webp)$/i, ".jpg"), { type: "image/jpeg" });
  } catch {
    return file;
  }
}

export function ClientFiles({ d, can, bookings }: { d: Detail; can: (p: string) => boolean; bookings: Booking[] }) {
  const clientId = d.client.id;
  const canWrite = can("documents.write");
  const isMobile = useIsMobile();
  const [files, setFiles] = useState<ClientFile[] | null>(null);
  const [generated, setGenerated] = useState<GeneratedDoc[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [view, setView] = useState<Viewable | null>(null);
  const [histFilter, setHistFilter] = useState<"all" | "files" | "rental" | "insurance" | "replaced">("all");
  const [showCompanion, setShowCompanion] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<{ type: FileType; replaceIds: string[] } | null>(null);

  const load = async () => {
    try {
      const [f, g] = await Promise.all([
        api<ClientFile[]>(`clients/${clientId}/files`),
        api<GeneratedDoc[]>(`clients/${clientId}/generated`).catch(() => [] as GeneratedDoc[]),
      ]);
      setFiles(f);
      setGenerated(g);
    } catch (e) {
      setError((e as Error).message);
      setFiles([]);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  const current = (t: FileType) => (files ?? []).filter((f) => f.docType === t && !f.replacedAt);
  const companionRelevant =
    showCompanion ||
    current("companion_license").length > 0 ||
    bookings.some((b) => !b.instructor_id) ||
    d.services.some((s) => s.price_snapshot?.support === "Personnel");

  const pick = (type: FileType, replaceIds: string[] = []) => {
    pending.current = { type, replaceIds };
    input.current?.click();
  };

  const upload = async (list: FileList) => {
    const p = pending.current;
    if (!p || !list.length) return;
    setError("");
    setBusy(p.type);
    try {
      // Remplacement : toutes les pièces choisies remplacent les versions actuelles de l'emplacement.
      let first = true;
      for (const raw of Array.from(list)) {
        const file = await shrinkImage(raw);
        const form = new FormData();
        form.append("file", file, file.name);
        form.append("docType", p.type);
        form.append("replaceIds", JSON.stringify(first ? p.replaceIds : []));
        const t = previewToken();
        const r = await fetch(`/api/clients/${clientId}/files`, {
          method: "POST",
          body: form,
          credentials: "same-origin",
          headers: t ? { Authorization: "Bearer " + t } : undefined,
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Échec de l'envoi de « ${raw.name} ».`);
        first = false;
      }
      setToast(p.replaceIds.length ? "Pièce remplacée — l'ancienne version reste dans l'historique." : "Pièce ajoutée au dossier.");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      pending.current = null;
    }
  };

  const remove = async (f: ClientFile) => {
    if (!window.confirm(`Supprimer définitivement « ${f.name} » du dossier ?`)) return;
    setBusy(f.docType);
    try {
      await api(`documents/${f.id}/delete`, {});
      setToast("Pièce supprimée.");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const retype = async (f: ClientFile, docType: FileType) => {
    try {
      await api(`clients/${clientId}/files/type`, { id: f.id, docType });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /* ------------------------------------------------------------ Historique */
  type HistItem = {
    key: string;
    date: string;
    kind: "file" | "rental" | "insurance";
    title: string;
    detail: string;
    replaced: boolean;
    view: Viewable | null;
    fileName: string;
  };
  const history = useMemo<HistItem[]>(() => {
    const a: HistItem[] = (files ?? []).map((f) => ({
      key: "f" + f.id,
      date: f.createdAt,
      kind: "file",
      title: TYPE_LABEL[f.docType],
      detail: [
        f.name,
        f.imported ? "importée du Google Drive" : f.uploadedBy ? `déposée par ${f.uploadedBy}` : null,
        f.replacedAt ? `remplacée le ${fmtDate(f.replacedAt)}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      replaced: Boolean(f.replacedAt),
      view: { name: f.name, url: f.url, mimeType: f.mimeType },
      fileName: f.name,
    }));
    const b: HistItem[] = generated.map((g) => ({
      key: "g" + g.id,
      date: g.createdAt,
      kind: g.kind,
      title: g.kind === "rental" ? "Fiche de location" : "Attestation d'assurance",
      detail: [g.vehicleLabel, `signée le ${g.signatureDate.split("-").reverse().join("/")}`, g.createdBy ? `générée par ${g.createdBy}` : null]
        .filter(Boolean)
        .join(" · "),
      replaced: false,
      view: g.url ? { name: g.fileName ?? "document.pdf", url: g.url, mimeType: "application/pdf" } : null,
      fileName: g.fileName ?? "document.pdf",
    }));
    return [...a, ...b].sort((x, y) => y.date.localeCompare(x.date));
  }, [files, generated]);
  const histShown = history.filter((h) =>
    histFilter === "all" ? true : histFilter === "files" ? h.kind === "file" && !h.replaced : histFilter === "replaced" ? h.replaced : h.kind === histFilter,
  );
  const counts = {
    files: history.filter((h) => h.kind === "file" && !h.replaced).length,
    rental: history.filter((h) => h.kind === "rental").length,
    insurance: history.filter((h) => h.kind === "insurance").length,
    replaced: history.filter((h) => h.replaced).length,
  };

  const fileRow = (f: ClientFile) => (
    <div key={f.id} className="cfFile">
      <button type="button" className="cfThumb" onClick={() => setView({ name: f.name, url: f.url, mimeType: f.mimeType })} aria-label={`Voir ${f.name}`}>
        {isImage(f) ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={f.url} alt="" loading="lazy" />
        ) : (
          <FileTypeIcon name={f.name} mime={f.mimeType} size={26} />
        )}
      </button>
      <div className="cfFileMain">
        <strong title={f.name}>{f.name}</strong>
        <small>
          {fmtDate(f.createdAt)} · {fmtSize(f.size)}
          {f.guessed && " · classée automatiquement"}
        </small>
        {canWrite && f.guessed && (
          <select className="cfRetype" value={f.docType} onChange={(e) => void retype(f, e.target.value as FileType)} aria-label="Type de pièce">
            {SLOTS.map((s) => (
              <option key={s.type} value={s.type}>
                {s.label}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="cfFileBtns">
        <button type="button" className="btnIconTiny" title="Voir" onClick={() => setView({ name: f.name, url: f.url, mimeType: f.mimeType })}>
          <Eye size={14} />
        </button>
        <a className="btnIconTiny" title="Télécharger" href={f.url} download={f.name}>
          <Download size={14} />
        </a>
        {canWrite && (
          <button type="button" className="btnIconTiny danger" title="Supprimer" onClick={() => void remove(f)}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </div>
  );

  return (
    <section className="card span3 clientFiles">
      <div className="clientDocsHead">
        <div>
          <h2>Pièces du dossier</h2>
          <small>Ajoutez, remplacez ou supprimez les pièces de l&apos;élève. Les anciennes versions restent dans l&apos;historique.</small>
        </div>
      </div>

      <input
        ref={input}
        type="file"
        hidden
        multiple
        accept="image/*,application/pdf,.heic,.heif,.doc,.docx"
        onChange={(e) => {
          if (e.target.files) void upload(e.target.files);
          e.target.value = "";
        }}
      />

      {error && (
        <p className="genWarn error">
          <AlertCircle size={14} /> {error}
        </p>
      )}

      {files === null ? (
        <p className="emptyHelp">
          <Loader2 size={14} className="spin" /> Chargement des pièces…
        </p>
      ) : (
        <div className="cfSlots">
          {SLOTS.filter((s) => s.type !== "companion_license" || companionRelevant).map((s) => {
            const list = current(s.type);
            const ok = list.length > 0;
            const Icon = s.icon;
            return (
              <div key={s.type} data-slot={s.type} className={`cfSlot ${ok ? "ok" : "missing"} ${s.type === "other" ? "other" : ""}`}>
                <div className="cfSlotHead">
                  <span className="cfSlotIcon">
                    <Icon size={18} />
                  </span>
                  <div>
                    <strong>{s.label}</strong>
                    <small>{s.hint}</small>
                  </div>
                  {s.type !== "other" && (
                    <span className={`cfStatus ${ok ? "ok" : ""}`}>
                      {ok ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />} {ok ? "Fournie" : "À fournir"}
                    </span>
                  )}
                </div>
                {list.length > 0 && <div className="cfFiles">{list.map(fileRow)}</div>}
                {canWrite && (
                  <div className="cfSlotBtns">
                    {busy === s.type ? (
                      <span className="cfBusy">
                        <Loader2 size={15} className="spin" /> Envoi…
                      </span>
                    ) : ok && s.type !== "other" ? (
                      <>
                        <button type="button" className="btnSecondary" onClick={() => pick(s.type)}>
                          <Plus size={15} /> Ajouter une page
                        </button>
                        <button type="button" className="btnSecondary" onClick={() => pick(s.type, list.map((f) => f.id))}>
                          <RefreshCw size={15} /> Remplacer
                        </button>
                      </>
                    ) : (
                      <button type="button" className="cfAdd" onClick={() => pick(s.type)}>
                        <Upload size={16} /> {s.type === "other" ? "Ajouter une pièce" : "Ajouter"}
                        {isMobile && <small>photo ou fichier</small>}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {!companionRelevant && canWrite && (
            <button type="button" className="cfMore" onClick={() => setShowCompanion(true)}>
              <Car size={15} /> L&apos;élève a un accompagnateur ? Ajouter son permis
            </button>
          )}
        </div>
      )}

      {/* ------------------------------------------------ Historique */}
      <div className="cfHistory">
        <div className="cfHistHead">
          <h3>
            <History size={16} /> Historique des documents <span className="statusPill">{history.length}</span>
          </h3>
          <div className="cfHistChips">
            {(
              [
                ["all", "Tout", history.length],
                ["files", "Pièces", counts.files],
                ["rental", "Fiches de location", counts.rental],
                ["insurance", "Attestations", counts.insurance],
                ["replaced", "Anciennes versions", counts.replaced],
              ] as const
            )
              .filter(([id, , n]) => id === "all" || n > 0)
              .map(([id, label, n]) => (
                <button key={id} type="button" className={histFilter === id ? "active" : ""} onClick={() => setHistFilter(id)}>
                  {label} <small>{n}</small>
                </button>
              ))}
          </div>
        </div>
        {histShown.length === 0 ? (
          <p className="emptyHelp">Aucun document pour le moment.</p>
        ) : (
          <ol className="cfTimeline">
            {histShown.map((h) => (
              <li key={h.key} className={`cfHist ${h.kind} ${h.replaced ? "replaced" : ""}`}>
                <span className="cfHistIcon">
                  {h.kind === "rental" ? <FileSignature size={15} /> : h.kind === "insurance" ? <ShieldCheck size={15} /> : <FileTypeIcon name={h.fileName} size={17} />}
                </span>
                <div className="cfHistMain">
                  <strong>
                    {h.title}
                    {h.replaced && <em>Ancienne version</em>}
                  </strong>
                  <small>{h.detail}</small>
                </div>
                <time>{fmtDate(h.date)}</time>
                {h.view && (
                  <div className="cfFileBtns">
                    <button type="button" className="btnIconTiny" title="Voir" onClick={() => setView(h.view)}>
                      <Eye size={14} />
                    </button>
                    <a className="btnIconTiny" title="Télécharger" href={h.view.url} download={h.fileName}>
                      <Download size={14} />
                    </a>
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>

      {toast && <div className="dToast">{toast}</div>}
      {view && <FileViewer file={view} mobile={isMobile} onClose={() => setView(null)} />}
    </section>
  );
}

/** Aperçu plein écran (image, PDF) — le bouton retour du téléphone le ferme. */
export function FileViewer({ file, mobile, onClose }: { file: Viewable; mobile: boolean; onClose: () => void }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    window.history.pushState({ cfPreview: true }, "");
    const onPop = () => closeRef.current();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && window.history.back();
    window.addEventListener("popstate", onPop);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  const close = () => window.history.back();
  const inline = `${file.url}?inline=1`;
  let body: React.ReactNode;
  if (isImage(file)) {
    // eslint-disable-next-line @next/next/no-img-element
    body = <img src={file.url} alt={file.name} className="dPreviewMedia" />;
  } else if (isPdf(file) && !mobile) {
    body = <iframe src={inline} title={file.name} className="dPreviewFrame" />;
  } else {
    body = (
      <div className="dPreviewNone">
        <FileTypeIcon name={file.name} mime={file.mimeType} size={72} />
        <p>{file.name}</p>
        <a className="dPreviewOpen" href={isPdf(file) ? inline : file.url} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={17} /> {isPdf(file) ? "Ouvrir le PDF" : "Télécharger pour ouvrir"}
        </a>
      </div>
    );
  }
  return createPortal(
    <div className="dPreview" onClick={close} role="dialog" aria-modal="true" aria-label={`Aperçu de ${file.name}`}>
      <div className="dPreviewBar" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="dPreviewClose dPreviewBack" onClick={close} aria-label="Fermer l'aperçu">
          <X size={18} />
        </button>
        <FileTypeIcon name={file.name} mime={file.mimeType} size={22} />
        <span className="dPreviewName">
          <strong>{file.name}</strong>
          <small />
        </span>
        <a className="btnSecondary dPreviewDl" href={file.url} download={file.name} aria-label="Télécharger">
          <Download size={16} /> <span>Télécharger</span>
        </a>
      </div>
      <div className="dPreviewBody" onClick={(e) => e.stopPropagation()}>
        {body}
      </div>
    </div>,
    document.body,
  );
}
