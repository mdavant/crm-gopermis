import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { clientInput, transaction, audit } from "./crm";
import { db } from "./db";
import { isMysqlMode, mysqlQuery, mysqlTransaction } from "./mysql.mjs";
import { HttpError } from "./auth";
import { normalizeSearch } from "../domain/pricing";

export const directoryInput = z.object({
  q: z.string().trim().max(200).default(""),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(5000).default(25),
  status: z.enum(["Prospect", "Actif", "Terminé", "Archivé"]).optional(),
});

function phoneKeyJs(value: string): string {
  const d = value.replace(/[^0-9]/g, "");
  if (d.length === 13 && d.startsWith("0033")) return "0" + d.slice(-9);
  if (d.length === 11 && d.startsWith("33")) return "0" + d.slice(-9);
  return d;
}

export async function searchClients(raw: unknown) {
  const x = directoryInput.parse(raw);

  if (isMysqlMode()) {
    const like = `%${x.q.trim()}%`;
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (x.q.trim()) {
      conditions.push(
        "(LOWER(first_name) LIKE LOWER(?) OR LOWER(last_name) LIKE LOWER(?) OR phone LIKE ? OR LOWER(COALESCE(email, '')) LIKE LOWER(?) OR id = ?)",
      );
      params.push(like, like, like, like, x.q.trim());
    }
    if (x.status) {
      conditions.push("status = ?");
      params.push(x.status);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRows = (await mysqlQuery(
      `SELECT COUNT(*) AS total FROM clients ${where}`,
      params,
    )) as Array<{ total: number }>;
    const total = Number(countRows[0]?.total ?? 0);

    const limit = Math.max(1, Math.min(100, Number(x.pageSize)));
    const offset = Math.max(0, (x.page - 1) * limit);

    const items = await mysqlQuery(
      `SELECT id, first_name, last_name, phone, email, address, birth_date, neph, category, notes, source, status,
              completed_at, created_at, version, updated_at
       FROM clients ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ${limit} OFFSET ${offset}`,
      params,
    );

    return {
      items,
      total,
      page: x.page,
      pageSize: x.pageSize,
      pages: Math.ceil(total / x.pageSize),
    };
  }

  const key = normalizeSearch(x.q);
  return transaction(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const values = [key, x.status ?? null];
    const where =
      "WHERE ($1='' OR search_key LIKE '%'||$1||'%') AND ($2::text IS NULL OR status=$2)";
    const total = (
      await c.query(
        "SELECT count(*)::integer AS total FROM client " + where,
        values,
      )
    ).rows[0].total;
    const items = (
      await c.query(
        "SELECT id,first_name,last_name,phone,email,source,status,created_at,version,updated_at FROM client " +
          where +
          " ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4",
        [...values, x.pageSize, (x.page - 1) * x.pageSize],
      )
    ).rows;
    return {
      items,
      total,
      page: x.page,
      pageSize: x.pageSize,
      pages: Math.ceil(total / x.pageSize),
    };
  });
}

export async function listClients(q: string) {
  return (await searchClients({ q, pageSize: 5000 })).items;
}

async function assertIdentity(
  c: PoolClient,
  phone: string,
  email: string | null,
  id: string | null = null,
) {
  const phoneKey = (await c.query("SELECT crm_phone_key($1) AS key", [phone]))
    .rows[0].key;
  const keys = [
    "phone:" + phoneKey,
    ...(email ? ["email:" + email.toLowerCase()] : []),
  ].sort();
  for (const key of keys)
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      key,
    ]);
  const found = await c.query(
    `SELECT id FROM client WHERE ($3::uuid IS NULL OR id<>$3) AND (crm_phone_key(phone)=crm_phone_key($1) OR ($2::text IS NOT NULL AND lower(email)=lower($2))) LIMIT 1`,
    [phone, email, id],
  );
  if (found.rowCount)
    throw new HttpError(
      409,
      "Un client avec ce téléphone ou cet email existe déjà. Vérifiez sa fiche avant de continuer.",
      "DUPLICATE_CLIENT",
    );
}

export async function createClient(raw: unknown, actor: string) {
  const x = clientInput.parse(raw);

  if (isMysqlMode()) {
    const id = randomUUID();
    const cleanEmail = x.email ? x.email.trim().toLowerCase() : null;
    const cleanPhone = phoneKeyJs(x.phone);

    return mysqlTransaction(async (conn) => {
      const [allExisting] = await conn.execute(
        cleanEmail
          ? "SELECT id, phone, email FROM clients WHERE LOWER(email) = ? OR phone = ?"
          : "SELECT id, phone, email FROM clients WHERE phone = ?",
        cleanEmail ? [cleanEmail, x.phone] : [x.phone],
      );
      const list = allExisting as Array<{ id: string; phone: string; email: string | null }>;
      if (
        list.some(
          (row) =>
            phoneKeyJs(row.phone) === cleanPhone ||
            (cleanEmail && row.email?.toLowerCase() === cleanEmail),
        )
      ) {
        throw new HttpError(
          409,
          "Un client avec ce téléphone ou cet email existe déjà. Vérifiez sa fiche avant de continuer.",
          "DUPLICATE_CLIENT",
        );
      }

      await conn.execute(
        `INSERT INTO clients (id, first_name, last_name, phone, email, address, birth_date, neph, notes, source, category)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          x.firstName,
          x.lastName,
          x.phone,
          cleanEmail,
          x.address || null,
          x.birthDate || null,
          x.neph ? x.neph.replace(/\s+/g, "") : null,
          x.notes ?? null,
          x.source,
          x.category || null,
        ],
      );

      await conn.execute(
        `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
         VALUES (?, ?, 'client.created', 'client', ?, ?)`,
        [randomUUID(), actor, id, JSON.stringify({ firstName: x.firstName, lastName: x.lastName })],
      );

      const [created] = await conn.execute("SELECT * FROM clients WHERE id = ?", [id]);
      return (created as Record<string, unknown>[])[0];
    });
  }

  return transaction(async (c) => {
    await assertIdentity(c, x.phone, x.email || null);
    const r = await c.query(
      "INSERT INTO client(first_name,last_name,phone,email,source) VALUES($1,$2,$3,$4,$5) RETURNING *",
      [x.firstName, x.lastName, x.phone, x.email || null, x.source],
    );
    await audit(c, actor, "client.created", r.rows[0].id);
    return r.rows[0];
  });
}

export async function getClientById(id: string) {
  z.uuid().parse(id);
  if (isMysqlMode()) {
    const rows = (await mysqlQuery("SELECT * FROM clients WHERE id = ? LIMIT 1", [
      id,
    ])) as Record<string, unknown>[];
    if (!rows.length) throw new HttpError(404, "Client introuvable");
    return rows[0];
  }
  const r = await db().query("SELECT * FROM client WHERE id = $1", [id]);
  if (!r.rowCount) throw new HttpError(404, "Client introuvable");
  return r.rows[0];
}

export async function updateClient(id: string, raw: unknown, actor: string) {
  z.uuid().parse(id);
  const x = clientInput
    .extend({ version: z.number().int().positive() })
    .parse(raw);

  if (isMysqlMode()) {
    const cleanEmail = x.email ? x.email.trim().toLowerCase() : null;
    const cleanPhone = phoneKeyJs(x.phone);

    return mysqlTransaction(async (conn) => {
      const [prevRows] = await conn.execute(
        "SELECT * FROM clients WHERE id = ? FOR UPDATE",
        [id],
      );
      const previous = (prevRows as Record<string, unknown>[])[0];
      if (!previous) throw new HttpError(404, "Client introuvable");
      if (Number(previous.version) !== x.version) {
        throw new HttpError(
          409,
          "Cette fiche a été modifiée entre-temps. Rechargez-la avant d’enregistrer.",
          "STALE_CLIENT",
        );
      }

      const [dupRows] = await conn.execute(
        cleanEmail
          ? "SELECT id, phone, email FROM clients WHERE id <> ? AND (LOWER(email) = ? OR phone = ?)"
          : "SELECT id, phone, email FROM clients WHERE id <> ? AND phone = ?",
        cleanEmail ? [id, cleanEmail, x.phone] : [id, x.phone],
      );
      const dups = dupRows as Array<{ id: string; phone: string; email: string | null }>;
      if (
        dups.some(
          (row) =>
            phoneKeyJs(row.phone) === cleanPhone ||
            (cleanEmail && row.email?.toLowerCase() === cleanEmail),
        )
      ) {
        throw new HttpError(
          409,
          "Un client avec ce téléphone ou cet email existe déjà. Vérifiez sa fiche avant de continuer.",
          "DUPLICATE_CLIENT",
        );
      }

      await conn.execute(
        `UPDATE clients
         SET first_name = ?, last_name = ?, phone = ?, email = ?, address = ?, birth_date = ?, neph = ?, notes = ?, source = ?,
             category = ?, version = version + 1
         WHERE id = ?`,
        [
          x.firstName,
          x.lastName,
          x.phone,
          cleanEmail,
          x.address !== undefined ? x.address || null : previous.address ? String(previous.address) : null,
          x.birthDate !== undefined ? x.birthDate || null : (previous.birth_date as string | Date | null) ?? null,
          x.neph !== undefined ? (x.neph ? x.neph.replace(/\s+/g, "") : null) : previous.neph ? String(previous.neph) : null,
          x.notes ?? (previous.notes ? String(previous.notes) : null),
          x.source,
          x.category !== undefined ? x.category || null : previous.category ? String(previous.category) : null,
          id,
        ],
      );

      await conn.execute(
        `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
         VALUES (?, ?, 'client.updated', 'client', ?, ?)`,
        [
          randomUUID(),
          actor,
          id,
          JSON.stringify({ fromVersion: x.version, toVersion: x.version + 1 }),
        ],
      );

      const [updated] = await conn.execute("SELECT * FROM clients WHERE id = ?", [id]);
      return (updated as Record<string, unknown>[])[0];
    });
  }

  return transaction(async (c) => {
    const previous = (
      await c.query("SELECT * FROM client WHERE id=$1 FOR UPDATE", [id])
    ).rows[0];
    if (!previous) throw new HttpError(404, "Client introuvable");
    if (previous.version !== x.version)
      throw new HttpError(
        409,
        "Cette fiche a été modifiée entre-temps. Rechargez-la avant d’enregistrer.",
        "STALE_CLIENT",
      );
    await assertIdentity(c, x.phone, x.email || null, id);
    const values = {
      first_name: x.firstName,
      last_name: x.lastName,
      phone: x.phone,
      email: x.email || null,
      source: x.source,
    };
    const changed = Object.entries(values)
      .filter(([k, v]) => previous[k] !== v)
      .map(([k]) => k);
    if (!changed.length) return previous;
    const r = await c.query(
      "UPDATE client SET first_name=$2,last_name=$3,phone=$4,email=$5,source=$6,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
      [id, x.firstName, x.lastName, x.phone, x.email || null, x.source],
    );
    await audit(c, actor, "client.updated", id, {
      fields: changed,
      fromVersion: x.version,
      toVersion: x.version + 1,
    });
    return r.rows[0];
  });
}

/**
 * Passe un élève en « Terminé » (il quitte la liste en cours) ou le remet en cours
 * avec son statut précédent. Rien n'est supprimé.
 */
export async function setClientCompletion(raw: unknown, actor: string) {
  const x = z.object({ id: z.uuid(), completed: z.boolean() }).parse(raw);
  if (!isMysqlMode()) {
    await db().query(
      x.completed
        ? "UPDATE client SET status='Terminé', version=version+1 WHERE id=$1 AND status<>'Archivé'"
        : "UPDATE client SET status='Actif', version=version+1 WHERE id=$1 AND status='Terminé'",
      [x.id],
    );
    return { ok: true };
  }
  return mysqlTransaction(async (conn) => {
    const [rows] = await conn.execute("SELECT status, status_before_completion FROM clients WHERE id = ? FOR UPDATE", [x.id]);
    const c = (rows as Record<string, unknown>[])[0];
    if (!c) throw new HttpError(404, "Client introuvable");
    if (x.completed) {
      if (c.status === "Terminé") return { ok: true };
      await conn.execute(
        "UPDATE clients SET status_before_completion = status, status = 'Terminé', completed_at = UTC_TIMESTAMP(3), version = version + 1 WHERE id = ?",
        [x.id],
      );
    } else {
      if (c.status !== "Terminé") return { ok: true };
      const back = ["Prospect", "Actif"].includes(String(c.status_before_completion)) ? String(c.status_before_completion) : "Actif";
      await conn.execute(
        "UPDATE clients SET status = ?, status_before_completion = NULL, completed_at = NULL, version = version + 1 WHERE id = ?",
        [back, x.id],
      );
    }
    await conn.execute(
      `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, 'client', ?, '{}')`,
      [randomUUID(), actor, x.completed ? "client.completed" : "client.reopened", x.id],
    );
    return { ok: true };
  });
}


/**
 * Déplacement groupé d'élèves : en cours, terminés ou archivés, dans n'importe quel sens.
 * Le statut d'avant (Prospect / Actif) est conservé pour pouvoir le restaurer.
 */
export async function setClientsStatus(raw: unknown, actor: string, canArchive = true) {
  const x = z
    .object({ ids: z.array(z.string().trim().min(1).max(64)).min(1).max(2000), target: z.enum(["ongoing", "completed", "archived"]) })
    .parse(raw);
  const ids = [...new Set(x.ids)];
  if (!isMysqlMode()) {
    const sql =
      x.target === "completed"
        ? "UPDATE client SET status='Terminé', version=version+1 WHERE id = ANY($1::uuid[]) AND status<>'Terminé'"
        : x.target === "archived"
          ? "UPDATE client SET status='Archivé', version=version+1 WHERE id = ANY($1::uuid[]) AND status<>'Archivé'"
          : "UPDATE client SET status='Actif', version=version+1 WHERE id = ANY($1::uuid[]) AND status IN ('Terminé','Archivé')";
    const r = await db().query(sql, [ids]);
    return { ok: true, changed: r.rowCount ?? 0 };
  }
  return mysqlTransaction(async (conn) => {
    const marks = ids.map(() => "?").join(",");
    if (!canArchive) {
      const [arch] = await conn.execute(`SELECT COUNT(*) AS n FROM clients WHERE id IN (${marks}) AND status = 'Archivé'`, ids);
      if (Number((arch as { n: number }[])[0]?.n) > 0)
        throw new HttpError(403, "Sortir des élèves des archives demande le droit d'archivage.", "FORBIDDEN");
    }
    const keep = "CASE WHEN status IN ('Prospect','Actif') THEN status ELSE status_before_completion END";
    const sql =
      x.target === "completed"
        ? `UPDATE clients SET status_before_completion = ${keep}, status = 'Terminé', completed_at = UTC_TIMESTAMP(3), version = version + 1
           WHERE id IN (${marks}) AND status <> 'Terminé'`
        : x.target === "archived"
          ? `UPDATE clients SET status_before_completion = ${keep}, status = 'Archivé', version = version + 1
             WHERE id IN (${marks}) AND status <> 'Archivé'`
          : `UPDATE clients SET status = CASE WHEN status_before_completion IN ('Prospect','Actif') THEN status_before_completion ELSE 'Actif' END,
               status_before_completion = NULL, completed_at = NULL, version = version + 1
             WHERE id IN (${marks}) AND status IN ('Terminé','Archivé')`;
    const [res] = await conn.execute(sql, ids);
    const changed = (res as { affectedRows?: number }).affectedRows ?? 0;
    await conn.execute(
      `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, 'client', 'bulk', ?)`,
      [randomUUID(), actor, `clients.bulk.${x.target}`, JSON.stringify({ ids, changed })],
    );
    return { ok: true, changed };
  });
}

/**
 * Élèves présents au planning (séance dans les `days` derniers jours ou à venir)
 * qui ne sont pas « Actif » : prospects, terminés ou archivés.
 */
export async function planningStatusCandidates(rawDays: unknown) {
  const days = z.coerce.number().int().min(1).max(365).catch(21).parse(rawDays ?? 21);
  if (!isMysqlMode()) return { days, candidates: [] };
  type Row = {
    id: string;
    first_name: string;
    last_name: string;
    status: string;
    sessions: number;
    last_at: Date | null;
    next_at: Date | null;
  };
  const rows = (await mysqlQuery(
    `SELECT c.id, c.first_name, c.last_name, c.status, COUNT(*) AS sessions,
            MAX(CASE WHEN b.start_at <= UTC_TIMESTAMP() THEN b.start_at END) AS last_at,
            MIN(CASE WHEN b.start_at > UTC_TIMESTAMP() THEN b.start_at END) AS next_at
       FROM bookings b JOIN clients c ON c.id = b.client_id
      WHERE b.status <> 'cancelled' AND b.start_at >= (UTC_TIMESTAMP() - INTERVAL ? DAY)
        AND c.status <> 'Actif'
      GROUP BY c.id, c.first_name, c.last_name, c.status
      ORDER BY c.last_name, c.first_name`,
    [days],
  )) as unknown as Row[];
  return {
    days,
    candidates: rows.map((r) => ({
      id: r.id,
      firstName: r.first_name,
      lastName: r.last_name,
      status: r.status,
      sessions: Number(r.sessions),
      lastAt: r.last_at ? new Date(r.last_at).toISOString() : null,
      nextAt: r.next_at ? new Date(r.next_at).toISOString() : null,
    })),
  };
}

/** Passe en « Actif » les élèves choisis parmi ceux présents au planning. */
export async function syncStatusesFromPlanning(raw: unknown, actor: string, canArchive: boolean) {
  const x = z
    .object({ ids: z.array(z.string().trim().min(1).max(64)).min(1).max(2000), days: z.number().int().min(1).max(365).default(21) })
    .parse(raw);
  if (!isMysqlMode()) throw new HttpError(501, "Disponible uniquement avec MySQL.");
  const ids = [...new Set(x.ids)];
  return mysqlTransaction(async (conn) => {
    const marks = ids.map(() => "?").join(",");
    const allowed = canArchive ? "('Prospect','Terminé','Archivé')" : "('Prospect','Terminé')";
    const [res] = await conn.execute(
      `UPDATE clients SET status = 'Actif', status_before_completion = NULL, completed_at = NULL, version = version + 1
        WHERE id IN (${marks}) AND status IN ${allowed}
          AND EXISTS (SELECT 1 FROM bookings b WHERE b.client_id = clients.id AND b.status <> 'cancelled'
                      AND b.start_at >= (UTC_TIMESTAMP() - INTERVAL ? DAY))`,
      [...ids, x.days],
    );
    const changed = (res as { affectedRows?: number }).affectedRows ?? 0;
    await conn.execute(
      `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'clients.sync_planning', 'client', 'bulk', ?)`,
      [randomUUID(), actor, JSON.stringify({ ids, days: x.days, changed })],
    );
    return { ok: true, changed };
  });
}
