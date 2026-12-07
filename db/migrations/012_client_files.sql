-- Pièces du dossier élève : type de pièce et versions remplacées.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS doc_type text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS replaced_at timestamptz;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS replaced_by_id uuid;
