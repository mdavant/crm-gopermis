-- Migration 007 : type d'heure choisi à la planification (la prestation devient facultative).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS hour_type VARCHAR(30) NULL;
