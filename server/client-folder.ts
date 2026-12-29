import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isMysqlMode, mysqlQuery, mysqlTransaction } from "./mysql.mjs";
import { HttpError, type AuthenticatedUser } from "./auth";
import { canUserAccessDocument, deleteDocument } from "./documents";

/**
 * Dossier élève façon Drive : sous-dossiers (`client_folders`) et fichiers (`documents.folder_id`).
 * Les versions remplacées d'une pièce restent dans l'historique et ne s'affichent pas ici.
 */

/** Arborescence créée à l'ouverture d'un dossier vide. `docTypes` : pièces classées automatiquement. */
export const DEFAULT_FOLDERS: { key: string; name: string; docTypes: string[] }[] = [
  { key: "identite", name: "Identité", docTypes: ["id_card"] },
  { key: "accompagnateur", name: "Permis accompagnateur", docTypes: ["companion_license"] },
  { key: "contrats", name: "Contrats & paiements", docTypes: [] },
  { key: "examens", name: "Examens", docTypes: [] },
  { key: "divers", name: "Divers", docTypes: [] },
];

export const GENERATED_FOLDER_ID = "generated";

export type ExplorerFolder = {
  id: string;
  parentId: string | null;
  name: string;
  createdAt: string;
  /** Nombre d'éléments directs (fichiers + sous-dossiers). */
  count: number;
  virtual?: boolean;
};
export type ExplorerFile = {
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

type Row = Record<string, unknown>;
type Conn = import("mysql2/promise").PoolConnection;
const iso = (v: unknown) => new Date(v as string | Date).toISOString();
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

function requireMysql() {
  if (!isMysqlMode()) throw new HttpError(501, "Dossiers élèves disponibles uniquement avec MySQL.");
}

async function assertClient(conn: Conn, clientId: string) {
  const [r] = await conn.execute("SELECT id FROM clients WHERE id = ? LIMIT 1", [clientId]);
  if (!(r as Row[]).length) throw new HttpError(404, "Élève introuvable", "CLIENT_NOT_FOUND");
}

async function folderOf(conn: Conn, clientId: string, id: string) {
  const [r] = await conn.execute("SELECT id, parent_id, name FROM client_folders WHERE id = ? AND client_id = ? LIMIT 1", [id, clientId]);
  const row = (r as Row[])[0];
  if (!row) throw new HttpError(404, "Dossier introuvable", "FOLDER_NOT_FOUND");
  return { id: String(row.id), parentId: row.parent_id ? String(row.parent_id) : null, name: String(row.name) };
}

async function uniqueFolderName(conn: Conn, clientId: string, parentId: string | null, wanted: string, exceptId?: string) {
  const [r] = await conn.execute(
    `SELECT id, name FROM client_folders WHERE client_id = ? AND ${parentId ? "parent_id = ?" : "parent_id IS NULL"}`,
    parentId ? [clientId, parentId] : [clientId],
  );
  const taken = new Set((r as Row[]).filter((x) => String(x.id) !== exceptId).map((x) => norm(String(x.name))));
  if (!taken.has(norm(wanted))) return wanted;
  for (let i = 2; i < 200; i++) if (!taken.has(norm(`${wanted} (${i})`))) return `${wanted} (${i})`;
  return `${wanted} ${randomUUID().slice(0, 4)}`;
}

async function auditLog(conn: Conn, actor: string, clientId: string, action: string, details: unknown) {
  await conn.execute(
    `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, 'client', ?, ?)`,
    [randomUUID(), actor, action, clientId, JSON.stringify(details)],
  );
}

/**
 * Crée l'arborescence type si l'élève n'a encore aucun dossier, puis range les pièces
 * d'identité et permis accompagnateur encore à la racine dans leur dossier.
 */
async function ensureDefaultFolders(conn: Conn, clientId: string, actor: string) {
  const [existing] = await conn.execute("SELECT id, name FROM client_folders WHERE client_id = ? AND parent_id IS NULL", [clientId]);
  const rows = existing as Row[];
  const byName = new Map(rows.map((r) => [norm(String(r.name)), String(r.id)]));
  const created: string[] = [];
  if (!rows.length) {
    for (const f of DEFAULT_FOLDERS) {
      const id = randomUUID();
      await conn.execute("INSERT INTO client_folders (id, client_id, parent_id, name, created_by) VALUES (?, ?, NULL, ?, ?)", [
        id,
        clientId,
        f.name,
        actor,
      ]);
      byName.set(norm(f.name), id);
      created.push(f.name);
    }
  }
  let filed = 0;
  for (const f of DEFAULT_FOLDERS) {
    const target = byName.get(norm(f.name));
    if (!target || !f.docTypes.length) continue;
    const marks = f.docTypes.map(() => "?").join(",");
    const [res] = await conn.execute(
      `UPDATE documents SET folder_id = ? WHERE client_id = ? AND folder_id IS NULL AND doc_type IN (${marks})
         AND NOT EXISTS (SELECT 1 FROM generated_documents g WHERE g.document_id = documents.id)`,
      [target, clientId, ...f.docTypes],
    );
    filed += (res as { affectedRows?: number }).affectedRows ?? 0;
  }
  if (created.length || filed) await auditLog(conn, actor, clientId, "client.folders.initialized", { created, filed });
}

/** Dossier où ranger une nouvelle pièce d'un type donné (null = racine). */
export async function defaultFolderForDocType(clientId: string, docType: string): Promise<string | null> {
  if (!isMysqlMode()) return null;
  const f = DEFAULT_FOLDERS.find((x) => x.docTypes.includes(docType));
  if (!f) return null;
  const rows = (await mysqlQuery("SELECT id, name FROM client_folders WHERE client_id = ? AND parent_id IS NULL", [clientId])) as Row[];
  const hit = rows.find((r) => norm(String(r.name)) === norm(f.name));
  return hit ? String(hit.id) : null;
}

/** Contenu complet du dossier élève (tous les sous-dossiers et fichiers actuels). */
export async function getClientExplorer(clientId: string, user: AuthenticatedUser, canWrite: boolean) {
  z.uuid().parse(clientId);
  requireMysql();
  if (canWrite) {
    await mysqlTransaction(async (conn) => {
      await assertClient(conn, clientId);
      await ensureDefaultFolders(conn, clientId, user.id);
    });
  }
  const folders = (await mysqlQuery(
    "SELECT id, parent_id, name, created_at FROM client_folders WHERE client_id = ? ORDER BY name",
    [clientId],
  )) as Row[];
  const docs = (await mysqlQuery(
    `SELECT d.id, d.folder_id, d.original_name, d.mime_type, d.file_size, d.created_at, d.uploaded_by, d.is_private, d.import_ref,
            u.name AS uploader, (g.document_id IS NOT NULL) AS is_generated
       FROM documents d
       LEFT JOIN users u ON u.id = d.uploaded_by
       LEFT JOIN (SELECT DISTINCT document_id FROM generated_documents) g ON g.document_id = d.id
      WHERE d.client_id = ? AND d.replaced_at IS NULL
      ORDER BY d.created_at DESC`,
    [clientId],
  )) as Row[];
  const files: ExplorerFile[] = docs
    .filter((r) => canUserAccessDocument(user, { uploaded_by: String(r.uploaded_by), is_private: Boolean(r.is_private) }))
    .map((r) => {
      const generated = Boolean(Number(r.is_generated));
      return {
        id: String(r.id),
        folderId: r.folder_id ? String(r.folder_id) : generated ? GENERATED_FOLDER_ID : null,
        name: String(r.original_name),
        mimeType: String(r.mime_type),
        size: Number(r.file_size || 0),
        createdAt: iso(r.created_at),
        uploadedBy: r.uploader ? String(r.uploader) : null,
        generated,
        imported: Boolean(r.import_ref),
        url: `/api/documents/${r.id}/download`,
      };
    });
  const list: ExplorerFolder[] = folders.map((f) => ({
    id: String(f.id),
    parentId: f.parent_id ? String(f.parent_id) : null,
    name: String(f.name),
    createdAt: iso(f.created_at),
    count: 0,
  }));
  if (files.some((f) => f.folderId === GENERATED_FOLDER_ID)) {
    list.push({ id: GENERATED_FOLDER_ID, parentId: null, name: "Documents générés", createdAt: new Date(0).toISOString(), count: 0, virtual: true });
  }
  const counts = new Map<string, number>();
  for (const f of list) if (f.parentId) counts.set(f.parentId, (counts.get(f.parentId) ?? 0) + 1);
  for (const f of files) if (f.folderId) counts.set(f.folderId, (counts.get(f.folderId) ?? 0) + 1);
  for (const f of list) f.count = counts.get(f.id) ?? 0;
  return { folders: list, files };
}

const fileName = z.string().trim().min(1).max(200).refine((s) => !/[\\/\u0000-\u001f]/.test(s), "Caractères interdits dans le nom");
const folderId = z.string().uuid();
const opInput = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create-folder"), name: fileName, parentId: folderId.nullable().default(null) }),
  z.object({ op: z.literal("rename-folder"), id: folderId, name: fileName }),
  z.object({ op: z.literal("delete-folder"), id: folderId }),
  z.object({ op: z.literal("rename-file"), id: z.uuid(), name: fileName }),
  z.object({
    op: z.literal("move"),
    fileIds: z.array(z.uuid()).max(500).default([]),
    folderIds: z.array(folderId).max(200).default([]),
    targetId: folderId.nullable(),
  }),
  z.object({ op: z.literal("delete-files"), ids: z.array(z.uuid()).min(1).max(500) }),
]);

/** Opérations sur le dossier élève (créer, renommer, déplacer, supprimer). */
export async function clientFolderOp(clientId: string, raw: unknown, user: AuthenticatedUser) {
  z.uuid().parse(clientId);
  requireMysql();
  const x = opInput.parse(raw);

  if (x.op === "delete-files") {
    const marks = x.ids.map(() => "?").join(",");
    const own = (await mysqlQuery(`SELECT id FROM documents WHERE client_id = ? AND id IN (${marks})`, [clientId, ...x.ids])) as Row[];
    if (own.length !== new Set(x.ids).size) throw new HttpError(404, "Fichier introuvable dans ce dossier élève.");
    for (const r of own) await deleteDocument(String(r.id), user);
    return { ok: true, deleted: own.length };
  }

  return mysqlTransaction(async (conn) => {
    await assertClient(conn, clientId);
    switch (x.op) {
      case "create-folder": {
        if (x.parentId) await folderOf(conn, clientId, x.parentId);
        const name = await uniqueFolderName(conn, clientId, x.parentId, x.name);
        const id = randomUUID();
        await conn.execute("INSERT INTO client_folders (id, client_id, parent_id, name, created_by) VALUES (?, ?, ?, ?, ?)", [
          id,
          clientId,
          x.parentId,
          name,
          user.id,
        ]);
        await auditLog(conn, user.id, clientId, "client.folder.created", { id, name, parentId: x.parentId });
        return { ok: true, id, name };
      }
      case "rename-folder": {
        const f = await folderOf(conn, clientId, x.id);
        const name = await uniqueFolderName(conn, clientId, f.parentId, x.name, f.id);
        await conn.execute("UPDATE client_folders SET name = ? WHERE id = ?", [name, f.id]);
        await auditLog(conn, user.id, clientId, "client.folder.renamed", { id: f.id, from: f.name, to: name });
        return { ok: true, name };
      }
      case "delete-folder": {
        // Le contenu n'est jamais supprimé : il remonte dans le dossier parent.
        const f = await folderOf(conn, clientId, x.id);
        const [subs] = await conn.execute("SELECT id, name FROM client_folders WHERE parent_id = ?", [f.id]);
        for (const s of subs as Row[]) {
          const name = await uniqueFolderName(conn, clientId, f.parentId, String(s.name), String(s.id));
          await conn.execute("UPDATE client_folders SET parent_id = ?, name = ? WHERE id = ?", [f.parentId, name, String(s.id)]);
        }
        const [moved] = await conn.execute("UPDATE documents SET folder_id = ? WHERE folder_id = ?", [f.parentId, f.id]);
        await conn.execute("DELETE FROM client_folders WHERE id = ?", [f.id]);
        const n = ((moved as { affectedRows?: number }).affectedRows ?? 0) + (subs as Row[]).length;
        await auditLog(conn, user.id, clientId, "client.folder.deleted", { id: f.id, name: f.name, movedUp: n });
        return { ok: true, movedUp: n };
      }
      case "rename-file": {
        const [r] = await conn.execute("SELECT original_name FROM documents WHERE id = ? AND client_id = ? LIMIT 1", [x.id, clientId]);
        const row = (r as Row[])[0];
        if (!row) throw new HttpError(404, "Fichier introuvable");
        const old = String(row.original_name);
        const ext = old.includes(".") ? old.slice(old.lastIndexOf(".")) : "";
        const name = ext && !x.name.toLowerCase().endsWith(ext.toLowerCase()) ? x.name + ext : x.name;
        await conn.execute("UPDATE documents SET original_name = ? WHERE id = ?", [name.slice(0, 255), x.id]);
        await auditLog(conn, user.id, clientId, "client.file.renamed", { id: x.id, from: old, to: name });
        return { ok: true, name };
      }
      case "move": {
        const target = x.targetId ? await folderOf(conn, clientId, x.targetId) : null;
        // Interdit de déplacer un dossier dans lui-même ou dans un de ses sous-dossiers.
        if (target && x.folderIds.length) {
          const [all] = await conn.execute("SELECT id, parent_id FROM client_folders WHERE client_id = ?", [clientId]);
          const parent = new Map((all as Row[]).map((r) => [String(r.id), r.parent_id ? String(r.parent_id) : null]));
          for (let cur: string | null = target.id; cur; cur = parent.get(cur) ?? null) {
            if (x.folderIds.includes(cur)) throw new HttpError(422, "Impossible de déplacer un dossier dans lui-même.");
          }
        }
        let n = 0;
        for (const id of x.folderIds) {
          const f = await folderOf(conn, clientId, id);
          if (f.parentId === (target?.id ?? null)) continue;
          const name = await uniqueFolderName(conn, clientId, target?.id ?? null, f.name, f.id);
          await conn.execute("UPDATE client_folders SET parent_id = ?, name = ? WHERE id = ?", [target?.id ?? null, name, f.id]);
          n++;
        }
        if (x.fileIds.length) {
          const marks = x.fileIds.map(() => "?").join(",");
          const [res] = await conn.execute(`UPDATE documents SET folder_id = ? WHERE client_id = ? AND id IN (${marks})`, [
            target?.id ?? null,
            clientId,
            ...x.fileIds,
          ]);
          n += (res as { affectedRows?: number }).affectedRows ?? 0;
        }
        await auditLog(conn, user.id, clientId, "client.items.moved", { files: x.fileIds, folders: x.folderIds, targetId: x.targetId });
        return { ok: true, moved: n };
      }
    }
  });
}
