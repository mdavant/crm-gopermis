"use client";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronRight,
  Download,
  Folder,
  FolderInput,
  FolderPlus,
  FolderOpen,
  HardDrive,
  MoreVertical,
  Pencil,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
  Camera,
  Check,
} from "lucide-react";
import { api, type Detail } from "../lib/api-types";
import { previewToken } from "../lib/session";
import { useIsMobile } from "../lib/use-mobile";
import { FileTypeIcon } from "./file-icons";
import { FileViewer, isImage, shrinkImage } from "./client-files";
import { Modal } from "./modal";

type Folder = { id: string; parentId: string | null; name: string; createdAt: string; count: number; virtual?: boolean };
type DFile = {
  id: string;
  folderId: string | null;
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
  uploadedBy: string | null;
  generated: boolean;
  imported: boolean;
  url: string;
};
type Explorer = { folders: Folder[]; files: DFile[] };
type Item = { kind: "folder"; f: Folder } | { kind: "file"; f: DFile };

const GENERATED = "generated";
const keyOf = (it: Item) => `${it.kind}:${it.f.id}`;
const sizeLabel = (n: number) =>
  n < 1024 ? `${n} o` : n < 1024 * 1024 ? `${Math.round(n / 1024)} Ko` : `${(n / (1024 * 1024)).toFixed(1).replace(".", ",")} Mo`;
const dateLabel = (v: string) => new Date(v).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
const DRAG_MIME = "application/x-gopermis-items";

/**
 * Dossier de l'élève façon Drive : sous-dossiers, dépôt de fichiers (glisser-déposer ou bouton),
 * déplacement par glisser-déposer ou « Déplacer vers… », renommage, suppression, aperçu.
 */
export function ClientDrive({ d, can }: { d: Detail; can: (p: string) => boolean }) {
  const clientId = d.client.id;
  const canWrite = can("documents.write");
  const isMobile = useIsMobile();
  const [data, setData] = useState<Explorer | null>(null);
  const [cwd, setCwd] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [view, setView] = useState<DFile | null>(null);
  const [menu, setMenu] = useState<{ it: Item; x: number; y: number } | null>(null);
  const [moveOf, setMoveOf] = useState<Item[] | null>(null);
  const [rename, setRename] = useState<Item | null>(null);
  const [newFolder, setNewFolder] = useState(false);
  const [addSheet, setAddSheet] = useState(false);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const camInput = useRef<HTMLInputElement>(null);
  const lastPick = useRef<string | null>(null);

  const flash = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(""), 3200);
  };

  const load = useCallback(async () => {
    try {
      setData(await api<Explorer>(`clients/${clientId}/explorer`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [clientId]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => setSel(new Set()), [cwd, q]);

  const folders = useMemo(() => data?.folders ?? [], [data]);
  const byId = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const current = cwd ? byId.get(cwd) ?? null : null;
  useEffect(() => {
    if (cwd && data && !byId.has(cwd)) setCwd(null);
  }, [cwd, data, byId]);
  const crumbs = useMemo(() => {
    const out: Folder[] = [];
    for (let c = current; c; c = c.parentId ? byId.get(c.parentId) ?? null : null) out.unshift(c);
    return out;
  }, [current, byId]);
  const inVirtual = cwd === GENERATED;

  const items: Item[] = useMemo(() => {
    if (!data) return [];
    const needle = q.trim().toLowerCase();
    if (needle) {
      // Recherche dans tout le dossier de l'élève.
      return [
        ...data.folders.filter((f) => f.name.toLowerCase().includes(needle)).map((f) => ({ kind: "folder" as const, f })),
        ...data.files.filter((f) => f.name.toLowerCase().includes(needle)).map((f) => ({ kind: "file" as const, f })),
      ];
    }
    const subs = data.folders
      .filter((f) => f.parentId === cwd)
      .sort((a, b) => Number(!!a.virtual) - Number(!!b.virtual) || a.name.localeCompare(b.name, "fr"));
    const files = data.files.filter((f) => f.folderId === cwd);
    return [...subs.map((f) => ({ kind: "folder" as const, f })), ...files.map((f) => ({ kind: "file" as const, f }))];
  }, [data, cwd, q]);

  const picked = items.filter((it) => sel.has(keyOf(it)));
  const pathOf = (folderId: string | null) => {
    const names: string[] = [];
    for (let c = folderId ? byId.get(folderId) : undefined; c; c = c.parentId ? byId.get(c.parentId) : undefined) names.unshift(c.name);
    return names.join(" › ") || "Racine";
  };

  /* ------------------------------------------------------------ actions */
  const op = async (body: Record<string, unknown>, success?: string) => {
    setBusy(true);
    setError("");
    try {
      const r = await api<Record<string, unknown>>(`clients/${clientId}/explorer`, body);
      if (success) flash(success);
      await load();
      return r;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const upload = async (list: FileList | File[], folderId: string | null) => {
    const files = Array.from(list);
    if (!files.length || !canWrite) return;
    const target = folderId === GENERATED ? null : folderId;
    setError("");
    setUploading({ done: 0, total: files.length });
    let ok = 0;
    for (const raw of files) {
      try {
        const file = await shrinkImage(raw);
        const form = new FormData();
        form.append("file", file, file.name);
        if (target) form.append("folderId", target);
        const t = previewToken();
        const r = await fetch(`/api/clients/${clientId}/documents`, {
          method: "POST",
          body: form,
          credentials: "same-origin",
          headers: t ? { Authorization: "Bearer " + t } : undefined,
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Échec de l'envoi de « ${raw.name} ».`);
        ok++;
      } catch (e) {
        setError((e as Error).message);
      }
      setUploading((u) => (u ? { ...u, done: u.done + 1 } : u));
    }
    setUploading(null);
    if (ok) flash(`${ok} fichier${ok > 1 ? "s" : ""} ajouté${ok > 1 ? "s" : ""} dans ${target ? `« ${byId.get(target)?.name} »` : "le dossier"}`);
    await load();
  };

  const moveItems = async (its: Item[], targetId: string | null) => {
    const movable = its.filter((it) => !(it.kind === "folder" && it.f.virtual));
    if (!movable.length || targetId === GENERATED) return;
    const r = await op(
      {
        op: "move",
        targetId,
        fileIds: movable.filter((i) => i.kind === "file").map((i) => i.f.id),
        folderIds: movable.filter((i) => i.kind === "folder").map((i) => i.f.id),
      },
      `Déplacé vers ${targetId ? `« ${byId.get(targetId)?.name} »` : "la racine"}`,
    );
    if (r) setSel(new Set());
  };

  const removeItems = async (its: Item[]) => {
    const files = its.filter((i): i is { kind: "file"; f: DFile } => i.kind === "file");
    const dirs = its.filter((i): i is { kind: "folder"; f: Folder } => i.kind === "folder" && !i.f.virtual);
    const parts = [
      files.length ? `${files.length} fichier${files.length > 1 ? "s" : ""} (suppression définitive)` : "",
      dirs.length ? `${dirs.length} dossier${dirs.length > 1 ? "s" : ""} (leur contenu remonte d'un niveau)` : "",
    ].filter(Boolean);
    if (!parts.length || !window.confirm(`Supprimer ${parts.join(" et ")} ?`)) return;
    for (const dir of dirs) await op({ op: "delete-folder", id: dir.f.id });
    if (files.length) await op({ op: "delete-files", ids: files.map((f) => f.f.id) });
    setSel(new Set());
    flash("Supprimé");
  };

  /* ------------------------------------------------------- interactions */
  const open = (it: Item) => {
    if (it.kind === "folder") {
      setQ("");
      setCwd(it.f.id);
    } else setView(it.f);
  };
  const toggle = (it: Item, range = false) => {
    const k = keyOf(it);
    setSel((s) => {
      const n = new Set(s);
      if (range && lastPick.current) {
        const ks = items.map(keyOf);
        const [a, b] = [ks.indexOf(lastPick.current), ks.indexOf(k)].sort((x, y) => x - y);
        if (a >= 0) ks.slice(a, b + 1).forEach((x) => n.add(x));
      } else if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
    lastPick.current = k;
  };
  const press = useRef<{ t: ReturnType<typeof setTimeout> | null; fired: boolean }>({ t: null, fired: false });
  const touchProps = (it: Item) => ({
    onTouchStart: () => {
      press.current.fired = false;
      press.current.t = setTimeout(() => {
        press.current.fired = true;
        if (canWrite) toggle(it);
        navigator.vibrate?.(15);
      }, 450);
    },
    onTouchEnd: () => press.current.t && clearTimeout(press.current.t),
    onTouchMove: () => press.current.t && clearTimeout(press.current.t),
  });
  const onItemClick = (e: React.MouseEvent, it: Item) => {
    if (press.current.fired) {
      press.current.fired = false;
      return;
    }
    if (canWrite && (e.ctrlKey || e.metaKey)) return toggle(it);
    if (canWrite && e.shiftKey) return toggle(it, true);
    if (sel.size && canWrite) return toggle(it);
    open(it);
  };

  // Glisser-déposer : éléments internes (déplacement) ou fichiers de l'ordinateur (dépôt).
  const dragStart = (e: React.DragEvent, it: Item) => {
    if (!canWrite || (it.kind === "folder" && it.f.virtual)) return e.preventDefault();
    const group = sel.has(keyOf(it)) ? picked : [it];
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(group.map(keyOf)));
    e.dataTransfer.effectAllowed = "move";
  };
  const dropTargetProps = (targetId: string | null, key: string) =>
    canWrite && targetId !== GENERATED
      ? {
          onDragOver: (e: React.DragEvent) => {
            const internal = e.dataTransfer.types.includes(DRAG_MIME);
            if (!internal && !e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = internal ? "move" : "copy";
            if (dropOn !== key) setDropOn(key);
          },
          onDragLeave: (e: React.DragEvent) => {
            if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropOn((v) => (v === key ? null : v));
          },
          onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setDropOn(null);
            const raw = e.dataTransfer.getData(DRAG_MIME);
            if (raw) {
              const keys: string[] = JSON.parse(raw);
              const all: Item[] = [
                ...folders.map((f) => ({ kind: "folder" as const, f })),
                ...(data?.files ?? []).map((f) => ({ kind: "file" as const, f })),
              ];
              const its = all.filter((i) => keys.includes(keyOf(i)) && !(i.kind === "folder" && i.f.id === targetId));
              void moveItems(its, targetId);
            } else if (e.dataTransfer.files.length) void upload(e.dataTransfer.files, targetId);
          },
        }
      : {};

  const openMenu = (e: React.MouseEvent, it: Item) => {
    e.preventDefault();
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({ it, x: Math.min(r.left, window.innerWidth - 230), y: Math.min(r.bottom + 4, window.innerHeight - 220) });
  };
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  /* ------------------------------------------------------------- rendu */
  const total = data?.files.length ?? 0;
  const menuActions = (it: Item) => {
    const virtual = it.kind === "folder" && it.f.virtual;
    return [
      { icon: it.kind === "folder" ? <FolderOpen size={16} /> : <Search size={16} />, label: it.kind === "folder" ? "Ouvrir" : "Aperçu", run: () => open(it) },
      ...(it.kind === "file"
        ? [{ icon: <Download size={16} />, label: "Télécharger", run: () => window.open(it.f.url, "_blank", "noopener") }]
        : []),
      ...(canWrite && !virtual
        ? [
            { icon: <Pencil size={16} />, label: "Renommer", run: () => setRename(it) },
            { icon: <FolderInput size={16} />, label: "Déplacer vers…", run: () => setMoveOf([it]) },
            { icon: <Trash2 size={16} />, label: "Supprimer", danger: true, run: () => void removeItems([it]) },
          ]
        : []),
    ];
  };

  const tile = (it: Item) => {
    const k = keyOf(it);
    const isSel = sel.has(k);
    const folderKey = it.kind === "folder" ? `f:${it.f.id}` : "";
    const meta =
      it.kind === "folder"
        ? `${it.f.count} élément${it.f.count > 1 ? "s" : ""}`
        : `${sizeLabel(it.f.size)} · ${dateLabel(it.f.createdAt)}`;
    return (
      <div
        key={k}
        className={`cdItem ${it.kind} ${isSel ? "sel" : ""} ${dropOn === folderKey ? "drop" : ""} ${it.kind === "folder" && it.f.virtual ? "virtual" : ""}`}
        role="button"
        tabIndex={0}
        draggable={canWrite && !isMobile && !(it.kind === "folder" && it.f.virtual)}
        onDragStart={(e) => dragStart(e, it)}
        onClick={(e) => onItemClick(e, it)}
        onDoubleClick={() => open(it)}
        onKeyDown={(e) => e.key === "Enter" && open(it)}
        onContextMenu={(e) => openMenu(e, it)}
        {...(isMobile ? touchProps(it) : {})}
        {...(it.kind === "folder" ? dropTargetProps(it.f.id, folderKey) : {})}
      >
        {canWrite && !(it.kind === "folder" && it.f.virtual) && (
          <button
            type="button"
            className="cdCheck"
            aria-label={isSel ? "Désélectionner" : "Sélectionner"}
            onClick={(e) => {
              e.stopPropagation();
              toggle(it, e.shiftKey);
            }}
          >
            {isSel && <Check size={13} />}
          </button>
        )}
        <span className="cdIcon">
          {it.kind === "folder" ? (
            it.f.virtual ? (
              <Sparkles size={isMobile ? 22 : 26} />
            ) : (
              <Folder size={isMobile ? 22 : 26} />
            )
          ) : isImage(it.f) && !isMobile ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={it.f.url} alt="" loading="lazy" />
          ) : (
            <FileTypeIcon name={it.f.name} mime={it.f.mimeType} size={isMobile ? 30 : 40} />
          )}
        </span>
        <span className="cdName">
          <strong title={it.f.name}>{it.f.name}</strong>
          <small>
            {meta}
            {q && it.kind === "file" ? ` · ${it.f.folderId === GENERATED ? "Documents générés" : pathOf(it.f.folderId)}` : ""}
          </small>
        </span>
        <button type="button" className="cdMore" aria-label={`Actions pour ${it.f.name}`} onClick={(e) => openMenu(e, it)}>
          <MoreVertical size={16} />
        </button>
      </div>
    );
  };

  return (
    <section
      className={`card cdCard ${dropOn === "cwd" ? "dropping" : ""}`}
      {...(cwd === GENERATED ? {} : dropTargetProps(cwd, "cwd"))}
    >
      <div className="cdHead">
        <div>
          <h2>
            <HardDrive size={18} /> Dossier de l&apos;élève
          </h2>
          <p>
            {total} fichier{total > 1 ? "s" : ""} · {folders.filter((f) => !f.virtual).length} dossier
            {folders.filter((f) => !f.virtual).length > 1 ? "s" : ""}
            {canWrite && !isMobile ? " · glissez des fichiers ici pour les ajouter" : ""}
          </p>
        </div>
        {canWrite && !inVirtual && (
          <div className="cdTools">
            <button type="button" className="btnSecondary" onClick={() => setNewFolder(true)} disabled={busy}>
              <FolderPlus size={15} /> <span>Nouveau dossier</span>
            </button>
            <button type="button" className="btnPrimary" onClick={() => (isMobile ? setAddSheet(true) : fileInput.current?.click())} disabled={!!uploading}>
              <Upload size={15} /> <span>Ajouter</span>
            </button>
          </div>
        )}
      </div>

      <div className="cdBar">
        <nav className="cdCrumbs" aria-label="Emplacement">
          <button type="button" className={`cdCrumb ${dropOn === "root" ? "drop" : ""}`} onClick={() => setCwd(null)} {...dropTargetProps(null, "root")}>
            <HardDrive size={14} /> <span>Dossier</span>
          </button>
          {crumbs.map((c) => (
            <React.Fragment key={c.id}>
              <ChevronRight size={14} className="cdSep" />
              <button
                type="button"
                className={`cdCrumb ${dropOn === "c:" + c.id ? "drop" : ""}`}
                onClick={() => setCwd(c.id)}
                {...dropTargetProps(c.id, "c:" + c.id)}
              >
                {c.name}
              </button>
            </React.Fragment>
          ))}
        </nav>
        <label className="cdSearch">
          <Search size={14} />
          <input type="search" placeholder="Rechercher dans le dossier" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>

      {picked.length > 0 && (
        <div className="cdSelBar">
          <button type="button" className="cdSelClose" onClick={() => setSel(new Set())} aria-label="Annuler la sélection">
            <X size={15} />
          </button>
          <strong>
            {picked.length} sélectionné{picked.length > 1 ? "s" : ""}
          </strong>
          <button type="button" onClick={() => setMoveOf(picked)} disabled={busy}>
            <FolderInput size={15} /> <span>Déplacer</span>
          </button>
          <button type="button" className="danger" onClick={() => void removeItems(picked)} disabled={busy}>
            <Trash2 size={15} /> <span>Supprimer</span>
          </button>
        </div>
      )}

      {error && (
        <p className="genWarn error" onClick={() => setError("")}>
          {error}
        </p>
      )}
      {uploading && (
        <div className="cdProgress">
          <span style={{ width: `${(uploading.done / uploading.total) * 100}%` }} />
          <small>
            Envoi {uploading.done}/{uploading.total}…
          </small>
        </div>
      )}

      {!data ? (
        <p className="cdEmpty">Chargement du dossier…</p>
      ) : items.length === 0 ? (
        <div className="cdEmpty">
          <FolderOpen size={30} />
          <p>{q ? "Aucun résultat dans ce dossier." : "Ce dossier est vide."}</p>
          {canWrite && !q && !inVirtual && (
            <button type="button" className="btnSecondary" onClick={() => (isMobile ? setAddSheet(true) : fileInput.current?.click())}>
              <Upload size={15} /> Ajouter des fichiers
            </button>
          )}
        </div>
      ) : (
        <div className={`cdGrid ${isMobile ? "list" : ""}`}>{items.map(tile)}</div>
      )}

      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void upload(e.target.files, cwd);
          e.target.value = "";
        }}
      />
      <input
        ref={camInput}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => {
          if (e.target.files) void upload(e.target.files, cwd);
          e.target.value = "";
        }}
      />

      {menu &&
        createPortal(
          isMobile ? (
            <div className="mSheetBg" onClick={() => setMenu(null)}>
              <div className="mBottomSheet" onClick={(e) => e.stopPropagation()}>
                <div className="mGrab" />
                <h3 className="cdSheetTitle">{menu.it.f.name}</h3>
                <div className="mFilterList">
                  {menuActions(menu.it).map((a) => (
                    <button
                      key={a.label}
                      type="button"
                      className={"danger" in a && a.danger ? "dangerTxt" : ""}
                      onClick={() => {
                        setMenu(null);
                        a.run();
                      }}
                    >
                      {a.icon} <span>{a.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="cdMenuBg" onClick={() => setMenu(null)} onContextMenu={(e) => (e.preventDefault(), setMenu(null))}>
              <div className="cdMenu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
                {menuActions(menu.it).map((a) => (
                  <button
                    key={a.label}
                    type="button"
                    className={"danger" in a && a.danger ? "danger" : ""}
                    onClick={() => {
                      setMenu(null);
                      a.run();
                    }}
                  >
                    {a.icon} {a.label}
                  </button>
                ))}
              </div>
            </div>
          ),
          document.body,
        )}

      {addSheet &&
        createPortal(
          <div className="mSheetBg" onClick={() => setAddSheet(false)}>
            <div className="mBottomSheet" onClick={(e) => e.stopPropagation()}>
              <div className="mGrab" />
              <h3 className="cdSheetTitle">Ajouter dans « {current?.name ?? "Dossier"} »</h3>
              <div className="mFilterList">
                <button type="button" onClick={() => (setAddSheet(false), camInput.current?.click())}>
                  <Camera size={17} /> <span>Prendre une photo</span>
                </button>
                <button type="button" onClick={() => (setAddSheet(false), fileInput.current?.click())}>
                  <Upload size={17} /> <span>Importer des fichiers</span>
                </button>
                <button type="button" onClick={() => (setAddSheet(false), setNewFolder(true))}>
                  <FolderPlus size={17} /> <span>Nouveau dossier</span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {newFolder && (
        <NameDialog
          title="Nouveau dossier"
          label={`Dans « ${current?.name ?? "Dossier de l'élève"} »`}
          initial=""
          confirm="Créer"
          onClose={() => setNewFolder(false)}
          onSubmit={async (name) => {
            const r = await op({ op: "create-folder", name, parentId: cwd }, `Dossier « ${name} » créé`);
            if (r) setNewFolder(false);
          }}
        />
      )}
      {rename && (
        <NameDialog
          title={rename.kind === "folder" ? "Renommer le dossier" : "Renommer le fichier"}
          initial={rename.kind === "file" ? rename.f.name.replace(/\.[^.]+$/, "") : rename.f.name}
          confirm="Renommer"
          onClose={() => setRename(null)}
          onSubmit={async (name) => {
            const r = await op(
              rename.kind === "folder" ? { op: "rename-folder", id: rename.f.id, name } : { op: "rename-file", id: rename.f.id, name },
              "Renommé",
            );
            if (r) setRename(null);
          }}
        />
      )}
      {moveOf && (
        <MoveDialog
          folders={folders.filter((f) => !f.virtual)}
          items={moveOf}
          onClose={() => setMoveOf(null)}
          onMove={async (target) => {
            await moveItems(moveOf, target);
            setMoveOf(null);
          }}
        />
      )}
      {view && <FileViewer file={view} mobile={isMobile} onClose={() => setView(null)} />}
      {toast && createPortal(<div className="dToast">{toast}</div>, document.body)}
    </section>
  );
}

function NameDialog({
  title,
  label,
  initial,
  confirm,
  onClose,
  onSubmit,
}: {
  title: string;
  label?: string;
  initial: string;
  confirm: string;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} close={onClose}>
      <form
        className="cdNameForm"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!v.trim()) return;
          setBusy(true);
          await onSubmit(v.trim());
          setBusy(false);
        }}
      >
        {label && <p>{label}</p>}
        <input autoFocus value={v} onChange={(e) => setV(e.target.value)} maxLength={200} placeholder="Nom" />
        <div className="syncActions">
          <button type="button" className="btnSecondary" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="btnPrimary" disabled={busy || !v.trim()}>
            {confirm}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function MoveDialog({
  folders,
  items,
  onClose,
  onMove,
}: {
  folders: Folder[];
  items: Item[];
  onClose: () => void;
  onMove: (target: string | null) => Promise<void>;
}) {
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Un dossier ne peut pas aller dans lui-même ni dans ses sous-dossiers.
  const blocked = useMemo(() => {
    const out = new Set(items.filter((i) => i.kind === "folder").map((i) => i.f.id));
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of folders)
        if (f.parentId && out.has(f.parentId) && !out.has(f.id)) {
          out.add(f.id);
          grew = true;
        }
    }
    return out;
  }, [folders, items]);
  const tree = (parent: string | null, depth: number): React.ReactNode[] =>
    folders
      .filter((f) => f.parentId === parent && !blocked.has(f.id))
      .sort((a, b) => a.name.localeCompare(b.name, "fr"))
      .flatMap((f) => [
        <button
          key={f.id}
          type="button"
          className={`cdTreeRow ${target === f.id ? "active" : ""}`}
          style={{ paddingLeft: 12 + depth * 18 }}
          onClick={() => setTarget(f.id)}
        >
          <Folder size={16} /> {f.name}
        </button>,
        ...tree(f.id, depth + 1),
      ]);
  return (
    <Modal title={`Déplacer ${items.length > 1 ? `${items.length} éléments` : `« ${items[0].f.name} »`}`} close={onClose}>
      <div className="cdMove">
        <div className="cdTree">
          <button type="button" className={`cdTreeRow ${target === null ? "active" : ""}`} onClick={() => setTarget(null)}>
            <HardDrive size={16} /> Dossier de l&apos;élève (racine)
          </button>
          {tree(null, 1)}
        </div>
        <div className="syncActions">
          <button type="button" className="btnSecondary" onClick={onClose}>
            Annuler
          </button>
          <button
            type="button"
            className="btnPrimary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await onMove(target);
              setBusy(false);
            }}
          >
            Déplacer ici
          </button>
        </div>
      </div>
    </Modal>
  );
}
