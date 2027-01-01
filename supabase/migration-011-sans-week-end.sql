-- Migration 011 : option « sans week-end » des ordres de mission
-- Ré-exécutable. Aucune donnée existante n'est supprimée.
-- Cochée par défaut, y compris pour les ordres existants ; modifiable ordre par ordre.
alter table public.missions add column if not exists skip_weekends boolean not null default true;

notify pgrst, 'reload schema';
