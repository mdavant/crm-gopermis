-- Type d'heure choisi à la planification (la prestation devient facultative).
ALTER TABLE booking ADD COLUMN IF NOT EXISTS hour_type text;
ALTER TABLE booking ALTER COLUMN service_id DROP NOT NULL;
