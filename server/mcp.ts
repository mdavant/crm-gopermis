/**
 * Serveur MCP (Model Context Protocol) du CRM GoPermis.
 *
 * Exposé sur /api/mcp (transport « Streamable HTTP », réponses JSON, sans état).
 * Chaque appel est authentifié par un jeton personnel (Profil → Connexion Claude Code)
 * et s'exécute avec les droits de son propriétaire ; un jeton « lecture » ne voit que
 * les outils de consultation.
 */
import { randomUUID } from "node:crypto";
import { z, ZodError } from "zod";
import { mysqlQuery, mysqlTransaction } from "./mysql.mjs";
import { HttpError } from "./auth";
import type { ApiTokenUser } from "./api-tokens";
import { createClient, getClientById, setClientsStatus, updateClient } from "./clients";
import { detail } from "./crm";
import {
  cancelBooking,
  completeBooking,
  createDirectBooking,
  instructorIdForUser,
  listBookings,
  resources,
  setBookingHourType,
} from "./scheduling";
import { listClientFiles } from "./client-files";
import { CLIENT_CATEGORIES, CLIENT_CATEGORY_IDS } from "../lib/client-categories";
import { HOUR_TYPES, HOUR_TYPE_IDS, defaultHourType, hourTypeOf } from "../lib/hour-types";

export const MCP_SERVER_INFO = { name: "gopermis-crm", title: "GoPermis CRM", version: "1.0.0" };
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const MCP_INSTRUCTIONS = `CRM de l'auto-école et loueur de voitures double commande GoPermis (Toulouse).
- Les heures sont en heure de Paris (Europe/Paris). Pour planifier, donne "debut" et "fin" au format AAAA-MM-JJTHH:MM (heure de Paris).
- Avant de planifier : appelle "ressources" pour connaître les identifiants des véhicules et moniteurs, et "occupation_journee" pour voir les créneaux pris.
- Un élève se retrouve avec "rechercher_eleves" (nom, téléphone ou e-mail) ; utilise ensuite son identifiant.
- Avant toute action qui modifie le CRM (planifier, annuler, valider une séance, changer un statut), résume l'action et fais-la confirmer par l'utilisateur.`;

type Json = Record<string, unknown>;
type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  /** Droit CRM nécessaire (en plus du droit d'écriture du jeton pour les outils `write`). */
  permission: string;
  write: boolean;
  destructive?: boolean;
  run: (args: Json, user: ApiTokenUser) => Promise<unknown>;
};

/* ----------------------------------------------------------------------------------------------
 * Outils de date et de mise en forme
 * -------------------------------------------------------------------------------------------- */

const PARIS = "Europe/Paris";

function parisParts(d: Date) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: PARIS,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => Number(f.find((p) => p.type === t)?.value);
  return { y: g("year"), m: g("month"), d: g("day"), h: g("hour"), mi: g("minute"), s: g("second") };
}

/** "2026-12-10T09:00" (heure de Paris) ou ISO avec fuseau → ISO UTC. */
export function parisLocalToIso(value: string): string {
  const v = value.trim();
  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(v)) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new HttpError(422, `Date invalide : ${value}`);
    return d.toISOString();
  }
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) throw new HttpError(422, `Date invalide : ${value} (attendu AAAA-MM-JJTHH:MM, heure de Paris)`);
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  const wanted = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = wanted;
  for (let i = 0; i < 3; i++) {
    const p = parisParts(new Date(guess));
    const seen = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
    guess += wanted - seen;
  }
  return new Date(guess).toISOString();
}

export function fmtParis(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  const p = parisParts(d);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
}

const todayParis = () => new Date().toLocaleDateString("en-CA", { timeZone: PARIS });
const addDaysIso = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dayStartUtc = (day: string) => new Date(parisLocalToIso(`${day}T00:00`));

function dateOnly(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

const categoryLabel = (id: unknown) => CLIENT_CATEGORIES.find((c) => c.id === id)?.label ?? null;
const STATUS_GROUP: Record<string, string> = { Prospect: "en cours", Actif: "en cours", Terminé: "terminé", Archivé: "archivé" };

function bookingView(b: Json) {
  return {
    id: b.id,
    debut: fmtParis(b.starts_at ?? b.start_at),
    fin: fmtParis(b.ends_at ?? b.end_at),
    duree_minutes: Number(b.minutes),
    statut: b.status === "completed" ? "réalisée" : b.status === "cancelled" ? "annulée" : "prévue",
    type_heure: hourTypeOf(b.hour_type as string)?.label ?? (b.session_kind === "exam" ? "Examen" : null),
    eleve: { id: b.client_id, nom: `${b.first_name ?? ""} ${b.last_name ?? ""}`.trim() },
    vehicule: { id: b.vehicle_id, nom: b.vehicle_label },
    moniteur: b.instructor_id ? { id: b.instructor_id, nom: b.instructor_name } : null,
    accompagnateur: b.instructor_id ? null : (b.companion_name ?? "accompagnateur personnel"),
    fiche_location: Boolean(b.rental_document_id),
    notes: b.notes || undefined,
  };
}

/* ----------------------------------------------------------------------------------------------
 * Contrôles d'accès propres au MCP
 * -------------------------------------------------------------------------------------------- */

const can = (u: ApiTokenUser, p: string) => u.permissions.includes("admin.full") || u.permissions.includes(p);
const ownOnly = (u: ApiTokenUser) => !can(u, "admin.full") && u.permissions.includes("planning.own_only");

/** Moniteur limité à ses séances : vérifie que la séance est la sienne. */
async function assertOwnBooking(u: ApiTokenUser, bookingId: string) {
  if (!ownOnly(u)) return;
  const mine = await instructorIdForUser(u);
  const rows = (await mysqlQuery("SELECT instructor_id FROM bookings WHERE id = ? LIMIT 1", [bookingId])) as Json[];
  if (!rows[0]) throw new HttpError(404, "Séance introuvable");
  if (!mine || rows[0].instructor_id !== mine)
    throw new HttpError(403, "Votre compte est limité à vos propres séances.", "FORBIDDEN");
}

/* ----------------------------------------------------------------------------------------------
 * Schémas d'entrée
 * -------------------------------------------------------------------------------------------- */

const uuid = z.uuid("Identifiant invalide");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format AAAA-MM-JJ");
const S = {
  str: (description: string, extra: Json = {}) => ({ type: "string", description, ...extra }),
  int: (description: string, extra: Json = {}) => ({ type: "integer", description, ...extra }),
  obj: (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false }),
};
const STATUS_ENUM = ["en_cours", "termine", "archive", "tous"];

/* ----------------------------------------------------------------------------------------------
 * Outils
 * -------------------------------------------------------------------------------------------- */

const tools: Tool[] = [
  {
    name: "rechercher_eleves",
    title: "Rechercher des élèves",
    description:
      "Liste les élèves (comptes clients) par nom, prénom, téléphone ou e-mail, avec filtres de statut et de catégorie. Renvoie aussi la prochaine séance prévue.",
    inputSchema: S.obj({
      recherche: S.str("Texte libre : nom, prénom, téléphone ou e-mail. Vide = tous."),
      statut: S.str("Dossiers en cours (défaut), terminés, archivés ou tous.", { enum: STATUS_ENUM }),
      categorie: S.str("Filière de l'élève.", { enum: [...CLIENT_CATEGORY_IDS] }),
      limite: S.int("Nombre maximum de résultats (défaut 25, max 200).", { minimum: 1, maximum: 200 }),
    }),
    permission: "clients.read",
    write: false,
    async run(args) {
      const x = z
        .object({
          recherche: z.string().trim().max(200).optional(),
          statut: z.enum(STATUS_ENUM as [string, ...string[]]).default("en_cours"),
          categorie: z.enum(CLIENT_CATEGORY_IDS).optional(),
          limite: z.number().int().min(1).max(200).default(25),
        })
        .parse(args);
      const conds: string[] = [];
      const params: unknown[] = [];
      if (x.recherche) {
        const words = x.recherche.split(/\s+/).filter(Boolean).slice(0, 4);
        for (const w of words) {
          const like = `%${w}%`;
          const digits = w.replace(/\D/g, "");
          conds.push(
            "(c.first_name LIKE ? OR c.last_name LIKE ? OR COALESCE(c.email,'') LIKE ? OR c.phone LIKE ?" +
              (digits.length >= 4 ? " OR REPLACE(REPLACE(REPLACE(c.phone,' ',''),'.',''),'-','') LIKE ?" : "") +
              ")",
          );
          params.push(like, like, like, like);
          if (digits.length >= 4) params.push(`%${digits}%`);
        }
      }
      if (x.statut === "en_cours") conds.push("c.status IN ('Prospect','Actif')");
      if (x.statut === "termine") conds.push("c.status = 'Terminé'");
      if (x.statut === "archive") conds.push("c.status = 'Archivé'");
      if (x.categorie) {
        conds.push("c.category = ?");
        params.push(x.categorie);
      }
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = (await mysqlQuery(
        `SELECT c.id, c.first_name, c.last_name, c.phone, c.email, c.category, c.status,
                (SELECT MIN(b.start_at) FROM bookings b WHERE b.client_id = c.id AND b.status = 'confirmed' AND b.start_at > UTC_TIMESTAMP()) AS next_at,
                (SELECT COUNT(*) FROM bookings b WHERE b.client_id = c.id AND b.status = 'completed') AS done
         FROM clients c ${where}
         ORDER BY c.last_name, c.first_name
         LIMIT ${x.limite + 1}`,
        params,
      )) as Json[];
      return {
        resultats: rows.slice(0, x.limite).map((c) => ({
          id: c.id,
          nom: `${c.first_name} ${c.last_name}`.trim(),
          telephone: c.phone,
          email: c.email || null,
          categorie: categoryLabel(c.category),
          statut: STATUS_GROUP[String(c.status)] ?? c.status,
          seances_realisees: Number(c.done),
          prochaine_seance: fmtParis(c.next_at),
        })),
        tronque: rows.length > x.limite,
      };
    },
  },
  {
    name: "fiche_eleve",
    title: "Fiche élève",
    description:
      "Dossier complet d'un élève : coordonnées, catégorie, statut, heures réalisées et prévues, séances récentes et à venir, prestations, notes et pièces du dossier.",
    inputSchema: S.obj({ eleveId: S.str("Identifiant de l'élève (voir rechercher_eleves).") }, ["eleveId"]),
    permission: "clients.read",
    write: false,
    async run(args, u) {
      const { eleveId } = z.object({ eleveId: uuid }).parse(args);
      const d = (await detail(eleveId, can(u, "payments.read"), false)) as Json & {
        client: Json;
        services: Json[];
        ledger: Json[];
        notes: Json[];
        payments: Json[];
      };
      const bookings = can(u, "schedule.read") ? ((await listBookings(eleveId)) as Json[]) : [];
      const now = Date.now();
      const past = bookings.filter((b) => new Date(String(b.starts_at)).getTime() <= now);
      const upcoming = bookings.filter((b) => new Date(String(b.starts_at)).getTime() > now);
      const minutes = (list: Json[], st?: string) =>
        list.filter((b) => !st || b.status === st).reduce((n, b) => n + Number(b.minutes || 0), 0);
      const files = can(u, "documents.read") ? await listClientFiles(eleveId, u).catch(() => []) : [];
      const c = d.client;
      return {
        id: c.id,
        nom: `${c.first_name} ${c.last_name}`.trim(),
        telephone: c.phone,
        email: c.email || null,
        adresse: c.address || null,
        date_naissance: dateOnly(c.birth_date),
        neph: c.neph || null,
        categorie: categoryLabel(c.category),
        statut: c.status,
        source: c.source,
        inscrit_le: fmtParis(c.created_at),
        notes_fiche: c.notes || null,
        dernier_type_heure: hourTypeOf(d.lastHourType as string)?.label ?? null,
        heures: {
          realisees: Math.round((minutes(bookings, "completed") / 60) * 10) / 10,
          prevues_a_venir: Math.round((minutes(upcoming, "confirmed") / 60) * 10) / 10,
        },
        seances_a_venir: upcoming.slice(0, 20).map(bookingView),
        seances_recentes: past.slice(-15).reverse().map(bookingView),
        prestations: d.services.map((s) => {
          const balance = d.ledger.filter((l) => l.service_id === s.id).reduce((n, l) => n + Number(l.minutes || 0), 0);
          const snap = (s.price_snapshot ?? {}) as Json;
          return {
            id: s.id,
            libelle: s.label,
            statut: s.status,
            modele: snap.model,
            encadrement: snap.support,
            solde_heures: Math.round((balance / 60) * 10) / 10,
            ...(can(u, "payments.read")
              ? {
                  total_euros: snap.totalCents ? Number(snap.totalCents) / 100 : undefined,
                  paye_euros:
                    d.payments.filter((p) => p.service_id === s.id).reduce((n, p) => n + Number(p.amount_cents || 0), 0) / 100,
                }
              : {}),
          };
        }),
        notes: d.notes.slice(0, 10).map((n) => ({ le: fmtParis(n.created_at), par: n.author, texte: n.body })),
        pieces: files.filter((f) => !f.replacedAt).map((f) => ({ nom: f.name, type: f.docType, ajoute_le: fmtParis(f.createdAt) })),
      };
    },
  },
  {
    name: "planning",
    title: "Consulter le planning",
    description:
      "Séances prévues et réalisées sur une période (heure de Paris), filtrables par moniteur, véhicule ou élève. Par défaut : aujourd'hui et les 6 jours suivants. Les séances annulées ne sont pas listées.",
    inputSchema: S.obj({
      debut: S.str("Premier jour, AAAA-MM-JJ (défaut : aujourd'hui)."),
      fin: S.str("Dernier jour inclus, AAAA-MM-JJ (défaut : début + 6 jours, max 93 jours)."),
      moniteurId: S.str("Ne garder que ce moniteur."),
      vehiculeId: S.str("Ne garder que ce véhicule."),
      eleveId: S.str("Ne garder que cet élève."),
    }),
    permission: "schedule.read",
    write: false,
    async run(args) {
      const x = z
        .object({ debut: day.optional(), fin: day.optional(), moniteurId: uuid.optional(), vehiculeId: uuid.optional(), eleveId: uuid.optional() })
        .parse(args);
      const start = x.debut ?? todayParis();
      const end = x.fin ?? addDaysIso(start, 6);
      if (end < start) throw new HttpError(422, "La date de fin précède la date de début.");
      if ((Date.parse(end) - Date.parse(start)) / 86400000 > 93) throw new HttpError(422, "Période limitée à 93 jours.");
      let rows = (await listBookings(x.eleveId, undefined, addDaysIso(start, -1), addDaysIso(end, 1))) as Json[];
      const lo = dayStartUtc(start).getTime();
      const hi = dayStartUtc(addDaysIso(end, 1)).getTime();
      rows = rows.filter((b) => {
        const t = new Date(String(b.starts_at)).getTime();
        return t >= lo && t < hi && b.status !== "cancelled";
      });
      if (x.moniteurId) rows = rows.filter((b) => b.instructor_id === x.moniteurId);
      if (x.vehiculeId) rows = rows.filter((b) => b.vehicle_id === x.vehiculeId);
      return {
        periode: { debut: start, fin: end },
        nombre: rows.length,
        heures: Math.round((rows.reduce((n, b) => n + Number(b.minutes || 0), 0) / 60) * 10) / 10,
        seances: rows.map(bookingView),
      };
    },
  },
  {
    name: "occupation_journee",
    title: "Occupation d'une journée",
    description:
      "Pour un jour donné, les créneaux déjà pris de chaque véhicule et de chaque moniteur actifs (séances et indisponibilités), pour trouver un créneau libre avant de planifier.",
    inputSchema: S.obj({ date: S.str("Jour, AAAA-MM-JJ (défaut : aujourd'hui).") }),
    permission: "schedule.read",
    write: false,
    async run(args) {
      const { date } = z.object({ date: day.optional() }).parse(args);
      const d = date ?? todayParis();
      const from = dayStartUtc(d);
      const to = dayStartUtc(addDaysIso(d, 1));
      const [res, books, unav] = await Promise.all([
        resources() as Promise<{ vehicles: Json[]; instructors: Json[] }>,
        mysqlQuery(
          `SELECT b.vehicle_id, b.instructor_id, b.start_at, b.end_at, c.first_name, c.last_name
           FROM bookings b JOIN clients c ON c.id = b.client_id
           WHERE b.status IN ('confirmed','completed') AND b.start_at < ? AND b.end_at > ? ORDER BY b.start_at`,
          [to, from],
        ) as Promise<Json[]>,
        mysqlQuery(
          `SELECT vehicle_id, instructor_id, starts_at, ends_at, reason FROM unavailabilities
           WHERE released_at IS NULL AND starts_at < ? AND ends_at > ? ORDER BY starts_at`,
          [to, from],
        ) as Promise<Json[]>,
      ]);
      const slot = (a: unknown, b: unknown) => `${fmtParis(a)?.slice(11)}–${fmtParis(b)?.slice(11)}`;
      const busy = (key: "vehicle_id" | "instructor_id", id: unknown) => [
        ...books.filter((b) => b[key] === id).map((b) => ({ creneau: slot(b.start_at, b.end_at), motif: `Séance ${b.first_name} ${b.last_name}` })),
        ...unav.filter((x) => x[key] === id).map((x) => ({ creneau: slot(x.starts_at, x.ends_at), motif: `Indisponible : ${x.reason}` })),
      ];
      return {
        date: d,
        vehicules: res.vehicles.filter((v) => v.active).map((v) => ({ id: v.id, nom: v.label, modele: v.model_label, occupe: busy("vehicle_id", v.id) })),
        moniteurs: res.instructors.filter((i) => i.active).map((i) => ({ id: i.id, nom: i.name, occupe: busy("instructor_id", i.id) })),
      };
    },
  },
  {
    name: "ressources",
    title: "Véhicules, moniteurs et listes",
    description:
      "Identifiants des véhicules et moniteurs actifs, types d'heure et catégories d'élèves acceptés. À appeler avant de planifier.",
    inputSchema: S.obj({}),
    permission: "schedule.read",
    write: false,
    async run(_args, u) {
      const res = (await resources()) as { vehicles: Json[]; instructors: Json[] };
      return {
        vehicules: res.vehicles
          .filter((v) => v.active)
          .map((v) => ({ id: v.id, nom: v.label, modele: v.model_label, immatriculation: v.registration_number ?? null, moniteur_obligatoire: v.model_id === "rs3" })),
        moniteurs: res.instructors.filter((i) => i.active).map((i) => ({ id: i.id, nom: i.name })),
        types_heure: HOUR_TYPES.map((h) => ({ id: h.id, libelle: h.label })),
        categories_eleves: CLIENT_CATEGORIES.map((c) => ({ id: c.id, libelle: c.label })),
        vous: { nom: u.name, moniteurId: await instructorIdForUser(u), limite_a_vos_seances: ownOnly(u) },
      };
    },
  },
  {
    name: "statistiques",
    title: "Statistiques",
    description: "Chiffres clés : élèves par statut et catégorie, séances et heures aujourd'hui, cette semaine et ce mois.",
    inputSchema: S.obj({}),
    permission: "clients.read",
    write: false,
    async run() {
      const today = todayParis();
      const t = new Date(`${today}T12:00:00Z`);
      const monday = addDaysIso(today, -((t.getUTCDay() + 6) % 7));
      const monthStart = `${today.slice(0, 8)}01`;
      const range = async (a: string, b: string) => {
        const r = (await mysqlQuery(
          `SELECT status, COUNT(*) AS n, COALESCE(SUM(minutes),0) AS m FROM bookings
           WHERE status <> 'cancelled' AND start_at >= ? AND start_at < ? GROUP BY status`,
          [dayStartUtc(a), dayStartUtc(b)],
        )) as Json[];
        const sum = (k: string, st?: string) => r.filter((x) => !st || x.status === st).reduce((n, x) => n + Number(x[k]), 0);
        return { seances: sum("n"), heures: Math.round((sum("m") / 60) * 10) / 10, heures_realisees: Math.round((sum("m", "completed") / 60) * 10) / 10 };
      };
      const [byStatus, byCat, jour, semaine, mois] = await Promise.all([
        mysqlQuery("SELECT status, COUNT(*) AS n FROM clients GROUP BY status") as Promise<Json[]>,
        mysqlQuery("SELECT category, COUNT(*) AS n FROM clients WHERE status IN ('Prospect','Actif') GROUP BY category") as Promise<Json[]>,
        range(today, addDaysIso(today, 1)),
        range(monday, addDaysIso(monday, 7)),
        range(monthStart, addDaysIso(`${today.slice(0, 7)}-28`, 4).slice(0, 8) + "01"),
      ]);
      const st = (names: string[]) => byStatus.filter((r) => names.includes(String(r.status))).reduce((n, r) => n + Number(r.n), 0);
      return {
        eleves: { en_cours: st(["Prospect", "Actif"]), termines: st(["Terminé"]), archives: st(["Archivé"]) },
        eleves_en_cours_par_categorie: byCat.map((r) => ({ categorie: categoryLabel(r.category) ?? "Non classé", nombre: Number(r.n) })),
        aujourd_hui: jour,
        cette_semaine: semaine,
        ce_mois: mois,
      };
    },
  },

  /* --------------------------------- Écriture --------------------------------- */
  {
    name: "creer_eleve",
    title: "Créer un élève",
    description: "Crée un nouveau dossier élève. Le téléphone est obligatoire ; les doublons (même téléphone ou e-mail) sont refusés.",
    inputSchema: S.obj(
      {
        prenom: S.str("Prénom."),
        nom: S.str("Nom."),
        telephone: S.str("Téléphone, ex. 06 12 34 56 78."),
        email: S.str("E-mail."),
        adresse: S.str("Adresse postale."),
        date_naissance: S.str("AAAA-MM-JJ."),
        neph: S.str("Numéro NEPH."),
        categorie: S.str("Filière.", { enum: [...CLIENT_CATEGORY_IDS] }),
        notes: S.str("Remarques libres."),
      },
      ["prenom", "nom", "telephone"],
    ),
    permission: "clients.write",
    write: true,
    async run(args, u) {
      const x = z
        .object({
          prenom: z.string(),
          nom: z.string(),
          telephone: z.string(),
          email: z.string().optional(),
          adresse: z.string().optional(),
          date_naissance: z.string().optional(),
          neph: z.string().optional(),
          categorie: z.string().optional(),
          notes: z.string().optional(),
        })
        .parse(args);
      const c = (await createClient(
        {
          firstName: x.prenom,
          lastName: x.nom,
          phone: x.telephone,
          email: x.email ?? "",
          address: x.adresse,
          birthDate: x.date_naissance ?? "",
          neph: x.neph ?? "",
          category: x.categorie ?? "",
          notes: x.notes,
          source: u.tokenProvider === "chatgpt" ? "ChatGPT (MCP)" : "Claude (MCP)",
        },
        u.id,
      )) as Json;
      return { ok: true, eleveId: c.id, nom: `${c.first_name} ${c.last_name}` };
    },
  },
  {
    name: "modifier_eleve",
    title: "Modifier un élève",
    description: "Met à jour les coordonnées ou la catégorie d'un élève. Seuls les champs fournis sont modifiés.",
    inputSchema: S.obj(
      {
        eleveId: S.str("Identifiant de l'élève."),
        prenom: S.str("Prénom."),
        nom: S.str("Nom."),
        telephone: S.str("Téléphone."),
        email: S.str("E-mail (chaîne vide pour effacer)."),
        adresse: S.str("Adresse."),
        date_naissance: S.str("AAAA-MM-JJ (chaîne vide pour effacer)."),
        neph: S.str("NEPH (chaîne vide pour effacer)."),
        categorie: S.str("Filière (chaîne vide = non classé).", { enum: [...CLIENT_CATEGORY_IDS, ""] }),
        notes: S.str("Remarques de la fiche (remplace le texte existant)."),
      },
      ["eleveId"],
    ),
    permission: "clients.write",
    write: true,
    async run(args, u) {
      const x = z
        .object({
          eleveId: uuid,
          prenom: z.string().optional(),
          nom: z.string().optional(),
          telephone: z.string().optional(),
          email: z.string().optional(),
          adresse: z.string().optional(),
          date_naissance: z.string().optional(),
          neph: z.string().optional(),
          categorie: z.string().optional(),
          notes: z.string().optional(),
        })
        .parse(args);
      const c = (await getClientById(x.eleveId)) as Json | undefined;
      if (!c) throw new HttpError(404, "Élève introuvable");
      const pick = <T>(v: T | undefined, cur: unknown) => (v !== undefined ? v : ((cur ?? undefined) as T | undefined));
      const updated = (await updateClient(
        x.eleveId,
        {
          firstName: pick(x.prenom, c.first_name),
          lastName: pick(x.nom, c.last_name),
          phone: pick(x.telephone, c.phone),
          email: pick(x.email, c.email) ?? "",
          address: pick(x.adresse, c.address) ?? undefined,
          birthDate: pick(x.date_naissance, dateOnly(c.birth_date)) ?? "",
          neph: pick(x.neph, c.neph) ?? "",
          category: pick(x.categorie, c.category) ?? "",
          notes: pick(x.notes, c.notes) ?? undefined,
          source: String(c.source || "Saisie manuelle"),
          version: Number(c.version),
        },
        u.id,
      )) as Json;
      return { ok: true, eleveId: x.eleveId, nom: `${updated?.first_name ?? c.first_name} ${updated?.last_name ?? c.last_name}` };
    },
  },
  {
    name: "changer_statut_eleves",
    title: "Déplacer des élèves (en cours / terminé / archivé)",
    description: "Déplace un ou plusieurs élèves vers « en cours », « terminé » ou « archivé ». Archiver ou désarchiver demande le droit d'archivage.",
    inputSchema: S.obj(
      {
        eleveIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 500, description: "Identifiants des élèves." },
        cible: S.str("Destination.", { enum: ["en_cours", "termine", "archive"] }),
      },
      ["eleveIds", "cible"],
    ),
    permission: "clients.write",
    write: true,
    async run(args, u) {
      const x = z.object({ eleveIds: z.array(uuid).min(1).max(500), cible: z.enum(["en_cours", "termine", "archive"]) }).parse(args);
      const target = x.cible === "en_cours" ? "ongoing" : x.cible === "termine" ? "completed" : "archived";
      if (target === "archived" && !can(u, "clients.archive")) throw new HttpError(403, "Droit d'archivage requis.", "FORBIDDEN");
      const r = await setClientsStatus({ ids: x.eleveIds, target }, u.id, can(u, "clients.archive"));
      return { ok: true, deplaces: r.changed };
    },
  },
  {
    name: "ajouter_note",
    title: "Ajouter une note à un élève",
    description: "Ajoute une note datée et signée au dossier de l'élève.",
    inputSchema: S.obj({ eleveId: S.str("Identifiant de l'élève."), texte: S.str("Contenu de la note (5000 caractères max).") }, ["eleveId", "texte"]),
    permission: "clients.write",
    write: true,
    async run(args, u) {
      const x = z.object({ eleveId: uuid, texte: z.string().trim().min(1).max(5000) }).parse(args);
      if (!(await getClientById(x.eleveId))) throw new HttpError(404, "Élève introuvable");
      await mysqlTransaction(async (conn) => {
        await conn.execute("INSERT INTO client_notes (id, client_id, body, created_by) VALUES (?, ?, ?, ?)", [randomUUID(), x.eleveId, x.texte, u.id]);
        await conn.execute(
          "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'note.created', 'client', ?, '{\"via\":\"mcp\"}')",
          [randomUUID(), u.id, x.eleveId],
        );
      });
      return { ok: true };
    },
  },
  {
    name: "planifier_seance",
    title: "Planifier une séance",
    description:
      "Réserve une séance pour un élève (heure de Paris). Indiquer soit un moniteur GoPermis, soit un accompagnateur personnel (nom + date d'obtention de son permis, 5 ans révolus). Sans type d'heure, reprend celui de la dernière séance de l'élève. Refusé si l'élève, le véhicule ou le moniteur est déjà pris.",
    inputSchema: S.obj(
      {
        eleveId: S.str("Identifiant de l'élève."),
        debut: S.str("Début, AAAA-MM-JJTHH:MM (heure de Paris)."),
        fin: S.str("Fin, AAAA-MM-JJTHH:MM (heure de Paris)."),
        vehiculeId: S.str("Identifiant du véhicule (voir ressources)."),
        moniteurId: S.str("Identifiant du moniteur GoPermis. Omettre pour un accompagnateur personnel."),
        accompagnateur_nom: S.str("Nom de l'accompagnateur personnel."),
        accompagnateur_permis_date: S.str("Date d'obtention du permis de l'accompagnateur, AAAA-MM-JJ."),
        type_heure: S.str("Type d'heure.", { enum: [...HOUR_TYPE_IDS] }),
      },
      ["eleveId", "debut", "fin", "vehiculeId"],
    ),
    permission: "schedule.write",
    write: true,
    async run(args, u) {
      const x = z
        .object({
          eleveId: uuid,
          debut: z.string(),
          fin: z.string(),
          vehiculeId: uuid,
          moniteurId: uuid.optional(),
          accompagnateur_nom: z.string().trim().min(1).max(150).optional(),
          accompagnateur_permis_date: day.optional(),
          type_heure: z.enum(HOUR_TYPE_IDS).optional(),
        })
        .parse(args);
      if (ownOnly(u)) {
        const mine = await instructorIdForUser(u);
        if (!mine || x.moniteurId !== mine) throw new HttpError(403, "Votre compte ne peut planifier qu'à votre nom de moniteur.", "FORBIDDEN");
      }
      let hourType = x.type_heure;
      if (!hourType) {
        const last = (await mysqlQuery(
          "SELECT hour_type FROM bookings WHERE client_id = ? AND hour_type IS NOT NULL ORDER BY created_at DESC LIMIT 1",
          [x.eleveId],
        )) as Json[];
        const cat = (await getClientById(x.eleveId)) as Json | undefined;
        hourType = hourTypeOf(last[0]?.hour_type as string)?.id ?? defaultHourType(cat?.category as string);
      }
      const b = (await createDirectBooking(
        {
          clientId: x.eleveId,
          hourType,
          vehicleId: x.vehiculeId,
          instructorId: x.moniteurId ?? null,
          companionName: x.moniteurId ? undefined : x.accompagnateur_nom,
          companionLicenseDate: x.moniteurId ? undefined : x.accompagnateur_permis_date,
          startsAt: parisLocalToIso(x.debut),
          endsAt: parisLocalToIso(x.fin),
          requestId: randomUUID(),
        },
        u.id,
      )) as Json;
      return {
        ok: true,
        seanceId: b.id,
        debut: fmtParis(b.starts_at ?? b.start_at),
        fin: fmtParis(b.ends_at ?? b.end_at),
        type_heure: hourTypeOf(hourType)?.label,
        rattachee_a_une_prestation: Boolean(b.service_id),
      };
    },
  },
  {
    name: "annuler_seance",
    title: "Annuler une séance",
    description: "Annule une séance prévue (pas une séance déjà réalisée). Le créneau redevient libre.",
    inputSchema: S.obj({ seanceId: S.str("Identifiant de la séance."), motif: S.str("Motif, conservé dans les notes de la séance.") }, ["seanceId"]),
    permission: "schedule.write",
    write: true,
    destructive: true,
    async run(args, u) {
      const x = z.object({ seanceId: uuid, motif: z.string().trim().max(500).optional() }).parse(args);
      await assertOwnBooking(u, x.seanceId);
      return cancelBooking(x.seanceId, { reason: x.motif }, u.id);
    },
  },
  {
    name: "valider_seance",
    title: "Marquer une séance réalisée",
    description: "Valide une séance terminée (après son heure de fin) : elle passe en « réalisée » et le compteur d'heures est mis à jour.",
    inputSchema: S.obj({ seanceId: S.str("Identifiant de la séance.") }, ["seanceId"]),
    permission: "sessions.complete",
    write: true,
    async run(args, u) {
      const { seanceId } = z.object({ seanceId: uuid }).parse(args);
      await assertOwnBooking(u, seanceId);
      const b = (await completeBooking(seanceId, u.id)) as Json;
      return { ok: true, seanceId, statut: b?.status === "completed" || b?.ok ? "réalisée" : b?.status };
    },
  },
  {
    name: "changer_type_heure",
    title: "Changer le type d'heure d'une séance",
    description: "Modifie le type d'heure d'une séance existante (heure complémentaire, candidat libre, examen permis, heures VTC, examen VTC).",
    inputSchema: S.obj({ seanceId: S.str("Identifiant de la séance."), type_heure: S.str("Nouveau type.", { enum: [...HOUR_TYPE_IDS] }) }, ["seanceId", "type_heure"]),
    permission: "schedule.write",
    write: true,
    async run(args, u) {
      const x = z.object({ seanceId: uuid, type_heure: z.enum(HOUR_TYPE_IDS) }).parse(args);
      await assertOwnBooking(u, x.seanceId);
      await setBookingHourType(x.seanceId, { hourType: x.type_heure }, u.id);
      return { ok: true, type_heure: hourTypeOf(x.type_heure)?.label };
    },
  },
];

/* ----------------------------------------------------------------------------------------------
 * Protocole JSON-RPC
 * -------------------------------------------------------------------------------------------- */

const allowed = (t: Tool, u: ApiTokenUser) => can(u, t.permission) && (!t.write || u.tokenScope === "write");

export function listTools(u: ApiTokenUser) {
  return tools
    .filter((t) => allowed(t, u))
    .map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: { title: t.title, readOnlyHint: !t.write, destructiveHint: Boolean(t.destructive), openWorldHint: false },
    }));
}

function errorText(e: unknown) {
  if (e instanceof ZodError)
    return "Paramètres invalides : " + e.issues.map((i) => `${i.path.join(".") || "entrée"} — ${i.message}`).join(" ; ");
  if (e instanceof HttpError) return e.message;
  console.error("MCP tool failure", e);
  return "Erreur interne du CRM. Réessayez ou contactez l'administrateur.";
}

export async function callTool(name: string, args: unknown, u: ApiTokenUser) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: "text", text: `Outil inconnu : ${name}` }] };
  if (!can(u, tool.permission))
    return { isError: true, content: [{ type: "text", text: "Votre compte n'a pas le droit d'utiliser cet outil." }] };
  if (tool.write && u.tokenScope !== "write")
    return { isError: true, content: [{ type: "text", text: "Ce jeton est en lecture seule. Créez un jeton « lecture et écriture » dans Profil." }] };
  try {
    const result = await tool.run((args && typeof args === "object" ? args : {}) as Json, u);
    const structured = result && typeof result === "object" && !Array.isArray(result) ? (result as Json) : { resultat: result };
    return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: errorText(e) }] };
  }
}

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json };

/** Traite un message JSON-RPC ; renvoie `null` pour une notification (pas de réponse). */
export async function handleRpc(input: unknown, u: ApiTokenUser): Promise<Json | null> {
  const msg: RpcRequest = input && typeof input === "object" && !Array.isArray(input) ? input as RpcRequest : {};
  const isNotification = msg.id === undefined;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Requête JSON-RPC invalide");
  if (msg.id !== undefined && msg.id !== null && typeof msg.id !== "string" && typeof msg.id !== "number")
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Identifiant JSON-RPC invalide" } };
  if (isNotification) return null;
  if (msg.params !== undefined && (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)))
    return fail(-32602, "Paramètres JSON-RPC invalides");
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return reply({
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
        instructions: MCP_INSTRUCTIONS + `\nConnecté en tant que ${u.name} (jeton ${u.tokenScope === "write" ? "lecture et écriture" : "lecture seule"}).`,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: listTools(u) });
    case "tools/call":
      return reply(await callTool(String(msg.params?.name ?? ""), msg.params?.arguments, u));
    case "resources/list":
      return reply({ resources: [] });
    case "prompts/list":
      return reply({ prompts: [] });
    default:
      return fail(-32601, `Méthode non prise en charge : ${msg.method}`);
  }
}
