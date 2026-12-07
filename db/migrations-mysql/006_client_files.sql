-- Migration 006 : pièces du dossier élève (type de pièce, versions remplacées conservées dans l'historique).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS doc_type VARCHAR(40) NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS replaced_at DATETIME(3) NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS replaced_by_id CHAR(36) NULL;
