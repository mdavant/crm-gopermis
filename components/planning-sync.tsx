"use client";
import { useEffect, useState } from "react";
import { CalendarCheck2 } from "lucide-react";
import { api } from "../lib/api-types";
import { Modal } from "./modal";

type Candidate = {
  id: string;
  firstName: string;
  lastName: string;
  status: string;
  sessions: number;
  lastAt: string | null;
  nextAt: string | null;
};

const fmt = (v: string | null) =>
  v ? new Date(v).toLocaleDateString("fr-FR", { day: "numeric", month: "short" }) : null;

/**
 * « Mettre à jour selon le planning » : liste les élèves qui ont eu (ou auront) une séance
 * récemment mais qui ne sont pas « en cours », et les y remet en un clic.
 */
export function PlanningSyncButton({
  canArchive,
  onDone,
  compact = false,
}: {
  canArchive: boolean;
  onDone: (message: string) => Promise<void> | void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(21);
  const [list, setList] = useState<Candidate[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setList(null);
    setError("");
    api<{ candidates: Candidate[] }>(`clients/planning-sync?days=${days}`)
      .then((r) => {
        if (!alive) return;
        setList(r.candidates);
        setPicked(new Set(r.candidates.filter((c) => canArchive || c.status !== "Archivé").map((c) => c.id)));
      })
      .catch((e) => alive && setError((e as Error).message));
    return () => {
      alive = false;
    };
  }, [open, days, canArchive]);

  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  async function apply() {
    if (!picked.size) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ changed: number }>("clients/planning-sync", { ids: [...picked], days });
      setOpen(false);
      await onDone(
        r.changed
          ? `${r.changed} élève${r.changed > 1 ? "s" : ""} remis en cours d'après le planning`
          : "Aucun changement : les statuts étaient déjà à jour",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={compact ? "mIconBtn" : "btnSecondary syncPlanBtn"}
        onClick={() => setOpen(true)}
        aria-label="Mettre à jour les statuts selon le planning"
        title="Mettre en cours les élèves présents au planning"
      >
        <CalendarCheck2 size={compact ? 18 : 15} />
        {!compact && <span>Mettre à jour selon le planning</span>}
      </button>
      {open && (
        <Modal title="Élèves en cours selon le planning" close={() => setOpen(false)}>
          <div className="syncPlan">
            <p className="syncIntro">
              Élèves ayant une séance au planning sur la période, à venir comprise, qui ne sont pas encore « en cours ».
            </p>
            <div className="syncDays" role="radiogroup" aria-label="Période">
              {[14, 21, 30, 60].map((d) => (
                <button key={d} type="button" className={days === d ? "active" : ""} onClick={() => setDays(d)}>
                  {d} jours
                </button>
              ))}
            </div>
            {error && <p className="genWarn error">{error}</p>}
            {!list ? (
              <p className="syncEmpty">Chargement…</p>
            ) : list.length === 0 ? (
              <p className="syncEmpty">Tout est à jour : chaque élève présent au planning est déjà en cours.</p>
            ) : (
              <>
                <div className="syncHead">
                  <span>
                    {picked.size} / {list.length} sélectionné{picked.size > 1 ? "s" : ""}
                  </span>
                  <button
                    type="button"
                    className="linkBtn"
                    onClick={() =>
                      setPicked(picked.size ? new Set() : new Set(list.filter((c) => canArchive || c.status !== "Archivé").map((c) => c.id)))
                    }
                  >
                    {picked.size ? "Tout décocher" : "Tout cocher"}
                  </button>
                </div>
                <ul className="syncList">
                  {list.map((c) => {
                    const locked = !canArchive && c.status === "Archivé";
                    return (
                      <li key={c.id}>
                        <label className={locked ? "locked" : ""}>
                          <input type="checkbox" checked={picked.has(c.id)} disabled={locked} onChange={() => toggle(c.id)} />
                          <span className="syncName">
                            <strong>
                              {c.firstName} {c.lastName}
                            </strong>
                            <small>
                              {c.sessions} séance{c.sessions > 1 ? "s" : ""}
                              {fmt(c.lastAt) ? ` · dernière le ${fmt(c.lastAt)}` : ""}
                              {fmt(c.nextAt) ? ` · prochaine le ${fmt(c.nextAt)}` : ""}
                              {locked ? " · droit d'archivage requis" : ""}
                            </small>
                          </span>
                          <span className={`syncStatus s-${c.status === "Terminé" ? "done" : c.status === "Archivé" ? "arch" : "pro"}`}>
                            {c.status}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            <div className="syncActions">
              <button type="button" className="btnSecondary" onClick={() => setOpen(false)}>
                Annuler
              </button>
              <button type="button" className="btnPrimary" disabled={busy || !list?.length || !picked.size} onClick={() => void apply()}>
                {busy ? "Mise à jour…" : `Mettre en cours (${picked.size})`}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
