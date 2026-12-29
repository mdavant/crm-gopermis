import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isMysqlMode, mysqlQuery, mysqlTransaction } from "./mysql.mjs";
import { HttpError, type AuthenticatedUser } from "./auth";
import { canUserAccessDocument, uploadDocument } from "./documents";
import { defaultFolderForDocType } from "./client-folder";

/** Emplacements de pièces d'un dossier élève. */
export const CLIENT_FILE_TYPES = ["id_card", "companion_license", "other"] as const;
export type ClientFileType = (typeof CLIENT_FILE_TYPES)[number];

export type ClientFile = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  docType: ClientFileType;
  /** Type deviné d'après le nom (pièces importées sans type). */
  guessed: boolean;
  createdAt: string;
  uploadedBy: string | null;
  replacedAt: string | null;
  url: string;
  imported: boolean;
};

/** Devine le type d'une pièce importée d'après son nom ou son dossier d'origine. */
export function guessFileType(name: string, folder?: string | null): ClientFileType {
  const s = `${folder ?? ""} ${name}`.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (/permis/.test(s) && /accomp|parent|tuteur|pere|mere|papa|maman/.test(s)) return "companion_license";
  if (/\b(cni|ci)\b|identit|passeport|passport|carte.?d.?id|titre.?de.?sejour|recto|verso/.test(s)) return "id_card";
  return "other";
}

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v ? new Date(v as string | Date).toISOString() : null);

/** Pièces déposées pour l'élève (versions remplacées comprises), hors documents générés. */
export async function listClientFiles(clientId: string, user: AuthenticatedUser): Promise<ClientFile[]> {
  z.uuid().parse(clientId);
  if (!isMysqlMode()) return [];
  const rows = (await mysqlQuery(
    `SELECT d.id, d.original_name, d.mime_type, d.file_size, d.doc_type, d.replaced_at, d.created_at, d.import_ref,
            d.uploaded_by, d.is_private, u.name AS uploader, f.name AS folder_name
     FROM documents d
     LEFT JOIN users u ON u.id = d.uploaded_by
     LEFT JOIN client_folders f ON f.id = d.folder_id
     WHERE d.client_id = ?
       AND NOT EXISTS (SELECT 1 FROM generated_documents g WHERE g.document_id = d.id)
     ORDER BY d.created_at DESC`,
    [clientId],
  )) as Row[];
  return rows
    .filter((r) => canUserAccessDocument(user, { uploaded_by: String(r.uploaded_by), is_private: Boolean(r.is_private) }))
    .map((r) => {
      const known = CLIENT_FILE_TYPES.includes(r.doc_type as ClientFileType);
      return {
        id: String(r.id),
        name: String(r.original_name),
        mimeType: String(r.mime_type),
        size: Number(r.file_size || 0),
        docType: known ? (r.doc_type as ClientFileType) : guessFileType(String(r.original_name), r.folder_name as string | null),
        guessed: !known,
        createdAt: iso(r.created_at)!,
        uploadedBy: r.uploader ? String(r.uploader) : null,
        replacedAt: iso(r.replaced_at),
        url: `/api/documents/${r.id}/download`,
        imported: Boolean(r.import_ref),
      };
    });
}

const uploadMeta = z.object({
  docType: z.enum(CLIENT_FILE_TYPES),
  /** Pièces actuelles que ce dépôt remplace (elles restent dans l'historique). */
  replaceIds: z.array(z.uuid()).max(50).default([]),
});

/** Dépose une pièce dans le dossier de l'élève, en remplaçant éventuellement les versions actuelles. */
export async function uploadClientFile(
  clientId: string,
  file: File,
  meta: unknown,
  user: AuthenticatedUser,
  ip: string | null,
) {
  z.uuid().parse(clientId);
  const m = uploadMeta.parse(meta);
  if (file.size > 40 * 1024 * 1024) throw new HttpError(413, "Fichier trop volumineux (40 Mo maximum pour une pièce).");
  const buf = Buffer.from(await file.arrayBuffer());
  const doc = await uploadDocument(
    {
      clientId,
      originalName: file.name || "piece",
      mimeType: file.type || "application/octet-stream",
      isPrivate: true,
      contentBase64: buf.toString("base64"),
    },
    user,
    ip,
  );
  if (isMysqlMode()) {
    await mysqlTransaction(async (conn) => {
      await conn.execute("UPDATE documents SET doc_type = ? WHERE id = ?", [m.docType, doc.id]);
      // Rangement : même dossier que la version remplacée, sinon le dossier type (Identité…).
      let folder: string | null = null;
      if (m.replaceIds.length) {
        const [prev] = await conn.execute("SELECT folder_id FROM documents WHERE id = ? AND client_id = ? LIMIT 1", [m.replaceIds[0], clientId]);
        folder = ((prev as Record<string, unknown>[])[0]?.folder_id as string | null) ?? null;
      }
      folder ??= await defaultFolderForDocType(clientId, m.docType);
      if (folder) await conn.execute("UPDATE documents SET folder_id = ? WHERE id = ?", [folder, doc.id]);
      if (m.replaceIds.length) {
        const marks = m.replaceIds.map(() => "?").join(",");
        await conn.execute(
          `UPDATE documents SET replaced_at = CURRENT_TIMESTAMP(3), replaced_by_id = ?, doc_type = COALESCE(doc_type, ?)
           WHERE client_id = ? AND replaced_at IS NULL AND id <> ? AND id IN (${marks})`,
          [doc.id, m.docType, clientId, doc.id, ...m.replaceIds],
        );
      }
      await conn.execute(
        `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details, ip_address)
         VALUES (?, ?, 'client.file.uploaded', 'client', ?, ?, ?)`,
        [randomUUID(), user.id, clientId, JSON.stringify({ documentId: doc.id, docType: m.docType, replaced: m.replaceIds }), ip],
      );
    });
  }
  return { ok: true, id: doc.id };
}

/** Change le type d'une pièce (ex. une pièce importée mal classée). */
export async function setClientFileType(clientId: string, raw: unknown, user: AuthenticatedUser) {
  const x = z.object({ id: z.uuid(), docType: z.enum(CLIENT_FILE_TYPES) }).parse(raw);
  if (!isMysqlMode()) return { ok: true };
  await mysqlQuery("UPDATE documents SET doc_type = ? WHERE id = ? AND client_id = ?", [x.docType, x.id, clientId]);
  await mysqlQuery(
    `INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'client.file.typed', 'client', ?, ?)`,
    [randomUUID(), user.id, clientId, JSON.stringify(x)],
  );
  return { ok: true };
}
