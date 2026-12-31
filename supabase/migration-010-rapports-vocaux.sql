-- =====================================================================
-- Migration 010 : rapports de journée dictés (transcription par Leexi)
-- Ré-exécutable. Aucune donnée existante n'est supprimée.
-- =====================================================================
-- Qui peut dicter : off = personne, staff = admin/RH (essai), all = toute l'équipe
alter table public.settings add column if not exists voice_access text not null default 'staff';
do $$ begin
  alter table public.settings add constraint settings_voice_access_ck check (voice_access in ('off','staff','all'));
exception when duplicate_object then null; end $$;

create table if not exists public.voice_reports (
  id uuid primary key default gen_random_uuid(),
  mission_id bigint not null references public.missions(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete set null default auth.uid(),
  work_date date not null,
  audio_path text,                 -- vidé quand l'audio est effacé
  duration_s int,
  status text not null default 'a_envoyer' check (status in ('a_envoyer','en_cours','a_relire','valide')),
  leexi_uuid text,
  summary text,                    -- résumé brut de Leexi
  transcript text,                 -- transcription brute de Leexi
  text text,                       -- texte relu et validé
  error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  validated_by uuid references public.profiles(id) on delete set null,
  validated_at timestamptz
);
create index if not exists idx_voice_mission on public.voice_reports(mission_id, work_date);
create index if not exists idx_voice_date on public.voice_reports(work_date);

create or replace function public.can_dictate(m bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select case voice_access when 'all' then is_staff() or is_member(m) when 'staff' then is_staff() else false end
    from settings where id = 1), false)
$$;
revoke all on function public.can_dictate(bigint) from public, anon;
grant execute on function public.can_dictate(bigint) to authenticated;

alter table public.voice_reports enable row level security;
revoke all on public.voice_reports from anon, authenticated;
grant select, delete on public.voice_reports to authenticated;
grant insert (id, mission_id, work_date, audio_path, duration_s) on public.voice_reports to authenticated;
grant all on public.voice_reports to service_role;

drop policy if exists vr_sel on public.voice_reports;
drop policy if exists vr_ins on public.voice_reports;
drop policy if exists vr_del on public.voice_reports;
-- Chacun voit ses propres rapports ; admin/RH voient tout
create policy vr_sel on public.voice_reports for select to authenticated using (is_staff() or user_id = auth.uid());
create policy vr_ins on public.voice_reports for insert to authenticated
  with check (user_id = auth.uid() and can_dictate(mission_id)
    and audio_path like mission_id::text || '/' || auth.uid()::text || '/%');
create policy vr_del on public.voice_reports for delete to authenticated
  using (is_staff() or (user_id = auth.uid() and status <> 'valide'));

-- Relire et valider : l'auteur une fois, admin/RH à tout moment
create or replace function public.validate_voice_report(p_id uuid, p_text text) returns void
language plpgsql security definer set search_path = public as $$
declare r voice_reports;
begin
  select * into r from voice_reports where id = p_id for update;
  if r.id is null or not (is_staff() or coalesce(r.user_id = auth.uid(), false)) then raise exception 'Rapport introuvable'; end if;
  if r.status = 'valide' and not is_staff() then raise exception 'Rapport déjà validé'; end if;
  if r.status not in ('a_relire','valide') then raise exception 'Le texte n''est pas encore prêt'; end if;
  if coalesce(trim(p_text), '') = '' then raise exception 'Le rapport est vide'; end if;
  update voice_reports set text = trim(p_text), status = 'valide', validated_by = auth.uid(), validated_at = now(), error = null where id = p_id;
end $$;
revoke all on function public.validate_voice_report(uuid, text) from public, anon;
grant execute on function public.validate_voice_report(uuid, text) to authenticated;

-- Stockage privé de l'audio : <mission>/<utilisateur>/<rapport>.<ext>, effacé après validation
insert into storage.buckets (id, name, public) values ('voice-reports','voice-reports', false) on conflict do nothing;
drop policy if exists vo_read on storage.objects;
drop policy if exists vo_write on storage.objects;
drop policy if exists vo_delete on storage.objects;
create policy vo_read on storage.objects for select to authenticated
  using (bucket_id = 'voice-reports' and (is_staff() or (storage.foldername(name))[2] = auth.uid()::text));
create policy vo_write on storage.objects for insert to authenticated
  with check (bucket_id = 'voice-reports' and (storage.foldername(name))[2] = auth.uid()::text
    and can_dictate(((storage.foldername(name))[1])::bigint));
create policy vo_delete on storage.objects for delete to authenticated
  using (bucket_id = 'voice-reports' and (is_staff() or (storage.foldername(name))[2] = auth.uid()::text));

notify pgrst, 'reload schema';
