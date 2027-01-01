-- =====================================================================
-- Monsieur Maréchal - Gestion de chantiers
-- Schéma Supabase complet (à exécuter une seule fois dans SQL Editor)
-- =====================================================================

-- ---------- Types ----------
do $$ begin
  create type user_role as enum ('admin','rh','collaborateur');
exception when duplicate_object then null; end $$;
do $$ begin
  create type mission_status as enum ('planifiee','en_cours','terminee','annulee');
exception when duplicate_object then null; end $$;
do $$ begin
  create type leave_type as enum ('conge','recuperation','maladie','autre');
exception when duplicate_object then null; end $$;
do $$ begin
  create type leave_status as enum ('en_attente','approuvee','refusee');
exception when duplicate_object then null; end $$;

-- ---------- Profils utilisateurs ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null default '',
  phone text,
  role user_role not null default 'collaborateur',
  active boolean not null default true,
  must_change_password boolean not null default true,
  created_at timestamptz not null default now()
);

-- ---------- Paramètres entreprise (ligne unique) ----------
create table if not exists public.settings (
  id int primary key default 1 check (id = 1),
  company_name text not null default 'Monsieur Maréchal',
  workshop_address text,
  workshop_lat double precision,
  workshop_lng double precision,
  report_email text,
  updated_at timestamptz not null default now()
);
insert into public.settings (id) values (1) on conflict do nothing;

-- ---------- Outils du magasin central ----------
create table if not exists public.tools (
  id bigint generated always as identity primary key,
  name text not null,
  reference text,
  category text,
  quantity int not null default 1,
  location text,
  notes text,
  created_at timestamptz not null default now()
);

-- ---------- Clients ----------
create table if not exists public.clients (
  id bigint generated always as identity primary key,
  name text not null,
  contact text,
  phone text,
  email text,
  address text not null,
  lat double precision,
  lng double precision,
  distance_km numeric(7,1),
  duration_min int,
  notes text,
  created_at timestamptz not null default now()
);

-- ---------- Ordres de mission ----------
create table if not exists public.missions (
  id bigint generated always as identity primary key,
  client_id bigint references public.clients(id) on delete set null,
  title text not null,
  address text not null,
  lat double precision,
  lng double precision,
  distance_km numeric(7,1),
  duration_min int,
  scheduled_date date not null,
  end_date date,
  skip_weekends boolean not null default true,
  start_time time,
  description text,
  materials text,
  status mission_status not null default 'planifiee',
  team_leader_id uuid references public.profiles(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.mission_members (
  mission_id bigint references public.missions(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete cascade,
  primary key (mission_id, user_id)
);

create table if not exists public.mission_tools (
  mission_id bigint references public.missions(id) on delete cascade,
  tool_id bigint references public.tools(id) on delete cascade,
  qty int not null default 1,
  primary key (mission_id, tool_id)
);

create table if not exists public.mission_files (
  id bigint generated always as identity primary key,
  mission_id bigint references public.missions(id) on delete cascade,
  path text not null,
  name text not null,
  created_at timestamptz not null default now()
);

-- ---------- Pointages ----------
create table if not exists public.time_entries (
  id bigint generated always as identity primary key,
  mission_id bigint not null references public.missions(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  work_date date not null,
  workshop_arrival timestamptz,
  site_arrival timestamptz,
  site_end timestamptz,
  note text,
  technical_note text,
  exclusion_note text,
  updated_at timestamptz not null default now(),
  unique (mission_id, user_id, work_date)
);

-- ---------- Rapports journaliers signés ----------
create table if not exists public.day_reports (
  id bigint generated always as identity primary key,
  mission_id bigint not null references public.missions(id) on delete cascade,
  work_date date not null,
  leader_id uuid references public.profiles(id) on delete set null,
  client_name text not null,
  signature_path text not null,
  signed_at timestamptz not null default now(),
  emailed boolean not null default false,
  unique (mission_id, work_date)
);

-- ---------- Congés / récupérations ----------
create table if not exists public.leave_requests (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  type leave_type not null default 'conge',
  start_date date not null,
  end_date date not null,
  hours numeric(6,2),
  reason text,
  status leave_status not null default 'en_attente',
  decided_by uuid references public.profiles(id),
  decided_at timestamptz,
  admin_comment text,
  created_at timestamptz not null default now(),
  check (end_date >= start_date)
);

-- ---------- Heures supplémentaires (mouvements) ----------
create table if not exists public.overtime_adjustments (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  hours numeric(6,2) not null,
  reason text,
  leave_request_id bigint references public.leave_requests(id) on delete set null,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now()
);

create or replace view public.overtime_balance with (security_invoker = true) as
  select p.id as user_id, coalesce(sum(a.hours), 0)::numeric(8,2) as balance
  from public.profiles p
  left join public.overtime_adjustments a on a.user_id = p.id
  group by p.id;

-- ---------- Dernière position connue ----------
create table if not exists public.user_locations (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  lat double precision not null,
  lng double precision not null,
  accuracy double precision,
  updated_at timestamptz not null default now()
);

-- =====================================================================
-- Fonctions d'aide (security definer : évitent la récursion RLS)
-- =====================================================================
create or replace function public.my_role() returns user_role
language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid() and active
$$;

create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select role in ('admin','rh') from profiles where id = auth.uid() and active), false)
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select role = 'admin' from profiles where id = auth.uid() and active), false)
$$;

create or replace function public.is_member(m bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from mission_members where mission_id = m and user_id = auth.uid())
$$;

create or replace function public.is_leader(m bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from missions where id = m and team_leader_id = auth.uid())
$$;

-- Création automatique du profil à la création d'un compte.
-- Le rôle vient de app_metadata (non modifiable par l'utilisateur).
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, email, full_name, phone, role, must_change_password)
  values (
    new.id, new.email,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    new.raw_user_meta_data->>'phone',
    coalesce((new.raw_app_meta_data->>'role')::user_role, 'collaborateur'),
    true
  ) on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Un collaborateur ne peut pas modifier son rôle ni son statut.
create or replace function public.protect_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- Appels serveur (Edge Functions, service_role) : pas de restriction
  if auth.uid() is null then return new; end if;
  if not is_staff() then
    new.role := old.role;
    new.active := old.active;
    new.email := old.email;
  end if;
  -- Seul un admin peut créer ou modifier un admin
  if (new.role = 'admin' or old.role = 'admin') and new.role is distinct from old.role and not is_admin() then
    new.role := old.role;
  end if;
  return new;
end $$;

drop trigger if exists profiles_protect on public.profiles;
create trigger profiles_protect before update on public.profiles
  for each row execute function public.protect_profile();

-- Récupération approuvée => débit automatique du compteur d'heures sup.
create or replace function public.leave_overtime_sync() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.type = 'recuperation' and coalesce(new.hours,0) > 0 then
    if new.status = 'approuvee' and old.status is distinct from 'approuvee' then
      insert into overtime_adjustments (user_id, hours, reason, leave_request_id, created_by)
      values (new.user_id, -new.hours, 'Récupération du ' || to_char(new.start_date,'DD/MM/YYYY'), new.id, auth.uid());
    elsif old.status = 'approuvee' and new.status <> 'approuvee' then
      delete from overtime_adjustments where leave_request_id = new.id;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists leave_overtime on public.leave_requests;
create trigger leave_overtime after update on public.leave_requests
  for each row execute function public.leave_overtime_sync();

-- Verrouillage des pointages après signature client
create or replace function public.lock_signed_entries() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not is_staff() and exists(select 1 from day_reports d
      where d.mission_id = coalesce(new.mission_id, old.mission_id)
        and d.work_date = coalesce(new.work_date, old.work_date)) then
    raise exception 'Journée déjà signée par le client : pointage verrouillé';
  end if;
  if tg_op <> 'DELETE' then new.updated_at := now(); return new; end if;
  return old;
end $$;

drop trigger if exists time_entries_lock on public.time_entries;
create trigger time_entries_lock before insert or update or delete on public.time_entries
  for each row execute function public.lock_signed_entries();

-- =====================================================================
-- Row Level Security
-- =====================================================================
alter table public.profiles enable row level security;
alter table public.settings enable row level security;
alter table public.tools enable row level security;
alter table public.clients enable row level security;
alter table public.missions enable row level security;
alter table public.mission_members enable row level security;
alter table public.mission_tools enable row level security;
alter table public.mission_files enable row level security;
alter table public.time_entries enable row level security;
alter table public.day_reports enable row level security;
alter table public.leave_requests enable row level security;
alter table public.overtime_adjustments enable row level security;
alter table public.user_locations enable row level security;

-- Nettoyage des politiques existantes (ré-exécution possible)
do $$ declare r record; begin
  for r in select policyname, tablename from pg_policies where schemaname = 'public' loop
    execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- profiles
create policy p_sel on public.profiles for select to authenticated using (true);
create policy p_upd_self on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
create policy p_upd_staff on public.profiles for update to authenticated using (is_staff()) with check (is_staff());

-- settings
create policy s_sel on public.settings for select to authenticated using (true);
create policy s_upd on public.settings for update to authenticated using (is_admin()) with check (is_admin());

-- tools : lecture pour tous, écriture admin/RH, suppression admin/RH
create policy t_sel on public.tools for select to authenticated using (true);
create policy t_ins on public.tools for insert to authenticated with check (is_staff());
create policy t_upd on public.tools for update to authenticated using (is_staff()) with check (is_staff());
create policy t_del on public.tools for delete to authenticated using (is_staff());

-- clients
create policy c_sel on public.clients for select to authenticated using (true);
create policy c_ins on public.clients for insert to authenticated with check (is_staff());
create policy c_upd on public.clients for update to authenticated using (is_staff()) with check (is_staff());
create policy c_del on public.clients for delete to authenticated using (is_admin());

-- missions
create policy m_sel on public.missions for select to authenticated using (is_staff() or is_member(id));
create policy m_ins on public.missions for insert to authenticated with check (is_staff());
create policy m_upd on public.missions for update to authenticated using (is_staff()) with check (is_staff());
create policy m_del on public.missions for delete to authenticated using (is_admin());

create policy mm_sel on public.mission_members for select to authenticated using (is_staff() or is_member(mission_id));
create policy mm_all on public.mission_members for all to authenticated using (is_staff()) with check (is_staff());

create policy mt_sel on public.mission_tools for select to authenticated using (is_staff() or is_member(mission_id));
create policy mt_all on public.mission_tools for all to authenticated using (is_staff()) with check (is_staff());

create policy mf_sel on public.mission_files for select to authenticated using (is_staff() or is_member(mission_id));
create policy mf_all on public.mission_files for all to authenticated using (is_staff()) with check (is_staff());

-- time_entries
create policy te_sel on public.time_entries for select to authenticated
  using (user_id = auth.uid() or is_staff() or is_leader(mission_id));
create policy te_ins on public.time_entries for insert to authenticated
  with check (is_staff() or ((user_id = auth.uid() and is_member(mission_id)) or is_leader(mission_id)));
create policy te_upd on public.time_entries for update to authenticated
  using (is_staff() or user_id = auth.uid() or is_leader(mission_id))
  with check (is_staff() or user_id = auth.uid() or is_leader(mission_id));
create policy te_del on public.time_entries for delete to authenticated using (is_staff());

-- day_reports : seul le chef d'équipe (ou admin/RH) fait signer
create policy dr_sel on public.day_reports for select to authenticated using (is_staff() or is_member(mission_id));
create policy dr_ins on public.day_reports for insert to authenticated with check (is_staff() or is_leader(mission_id));
create policy dr_upd on public.day_reports for update to authenticated using (is_staff()) with check (is_staff());
create policy dr_del on public.day_reports for delete to authenticated using (is_admin());

-- leave_requests
create policy lr_sel on public.leave_requests for select to authenticated using (user_id = auth.uid() or is_staff());
create policy lr_ins on public.leave_requests for insert to authenticated with check (user_id = auth.uid() and status = 'en_attente');
create policy lr_upd on public.leave_requests for update to authenticated using (is_staff()) with check (is_staff());
create policy lr_del on public.leave_requests for delete to authenticated
  using (is_staff() or (user_id = auth.uid() and status = 'en_attente'));

-- overtime_adjustments : mis à jour par admin/RH uniquement
create policy oa_sel on public.overtime_adjustments for select to authenticated using (user_id = auth.uid() or is_staff());
create policy oa_ins on public.overtime_adjustments for insert to authenticated with check (is_staff());
create policy oa_del on public.overtime_adjustments for delete to authenticated using (is_admin());

-- user_locations : chacun publie sa position, seul l'admin la consulte
create policy ul_sel on public.user_locations for select to authenticated using (is_admin() or user_id = auth.uid());
create policy ul_ins on public.user_locations for insert to authenticated with check (user_id = auth.uid());
create policy ul_upd on public.user_locations for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- =====================================================================
-- Stockage des fichiers (plans, documents, signatures)
-- =====================================================================
insert into storage.buckets (id, name, public) values ('mission-files','mission-files', false) on conflict do nothing;
insert into storage.buckets (id, name, public) values ('signatures','signatures', false) on conflict do nothing;

drop policy if exists mf_read on storage.objects;
drop policy if exists mf_write on storage.objects;
drop policy if exists mf_delete on storage.objects;
drop policy if exists sg_read on storage.objects;
drop policy if exists sg_write on storage.objects;

-- Chemin attendu : <mission_id>/<fichier>
create policy mf_read on storage.objects for select to authenticated
  using (bucket_id = 'mission-files' and (is_staff() or is_member(((storage.foldername(name))[1])::bigint)));
create policy mf_write on storage.objects for insert to authenticated
  with check (bucket_id = 'mission-files' and is_staff());
create policy mf_delete on storage.objects for delete to authenticated
  using (bucket_id = 'mission-files' and is_staff());

create policy sg_read on storage.objects for select to authenticated
  using (bucket_id = 'signatures' and (is_staff() or is_member(((storage.foldername(name))[1])::bigint)));
create policy sg_write on storage.objects for insert to authenticated
  with check (bucket_id = 'signatures' and (is_staff() or is_leader(((storage.foldername(name))[1])::bigint)));

-- =====================================================================
-- Index
-- =====================================================================
create index if not exists idx_missions_date on public.missions(scheduled_date);
create index if not exists idx_te_user_date on public.time_entries(user_id, work_date);
create index if not exists idx_te_mission on public.time_entries(mission_id, work_date);
create index if not exists idx_lr_user on public.leave_requests(user_id);
create index if not exists idx_oa_user on public.overtime_adjustments(user_id);

-- =====================================================================
-- PREMIER ADMINISTRATEUR
-- 1) Authentication > Users > Add user (email + mot de passe, "Auto confirm")
-- 2) Exécuter (en remplaçant l'email) :
--    update public.profiles set role = 'admin', must_change_password = false,
--      full_name = 'Mathieu Maréchal' where email = 'VOTRE_EMAIL';
-- =====================================================================

-- =====================================================================
-- Migration 002 : photos de réalisation par chantier et par journée
-- =====================================================================
create table if not exists public.mission_photos (
  id bigint generated always as identity primary key,
  mission_id bigint not null references public.missions(id) on delete cascade,
  work_date date not null,
  user_id uuid references public.profiles(id) on delete set null,
  path text not null,
  caption text,
  created_at timestamptz not null default now()
);
create index if not exists idx_photos_mission on public.mission_photos(mission_id, work_date);

alter table public.mission_photos enable row level security;

drop policy if exists ph_sel on public.mission_photos;
drop policy if exists ph_ins on public.mission_photos;
drop policy if exists ph_upd on public.mission_photos;
drop policy if exists ph_del on public.mission_photos;

-- Lecture : admin/RH et membres de l'équipe
create policy ph_sel on public.mission_photos for select to authenticated
  using (is_staff() or is_member(mission_id));
-- Ajout : membre de l'équipe tant que la journée n'est pas signée, admin/RH toujours
create policy ph_ins on public.mission_photos for insert to authenticated
  with check (is_staff() or (user_id = auth.uid() and is_member(mission_id)
    and not exists (select 1 from day_reports d where d.mission_id = mission_photos.mission_id and d.work_date = mission_photos.work_date)));
create policy ph_upd on public.mission_photos for update to authenticated
  using (is_staff() or user_id = auth.uid()) with check (is_staff() or user_id = auth.uid());
-- Suppression : auteur avant signature, admin/RH toujours
create policy ph_del on public.mission_photos for delete to authenticated
  using (is_staff() or (user_id = auth.uid()
    and not exists (select 1 from day_reports d where d.mission_id = mission_photos.mission_id and d.work_date = mission_photos.work_date)));

-- Stockage : chemin <mission_id>/<date>/<fichier>.jpg
insert into storage.buckets (id, name, public) values ('mission-photos','mission-photos', false) on conflict do nothing;

drop policy if exists mp_read on storage.objects;
drop policy if exists mp_write on storage.objects;
drop policy if exists mp_delete on storage.objects;

create policy mp_read on storage.objects for select to authenticated
  using (bucket_id = 'mission-photos' and (is_staff() or is_member(((storage.foldername(name))[1])::bigint)));
create policy mp_write on storage.objects for insert to authenticated
  with check (bucket_id = 'mission-photos' and (is_staff() or is_member(((storage.foldername(name))[1])::bigint)));
create policy mp_delete on storage.objects for delete to authenticated
  using (bucket_id = 'mission-photos' and (is_staff() or owner_id = auth.uid()::text));

-- =====================================================================
-- Migration 003 : types de congés paramétrables et compteurs annuels
-- =====================================================================

-- ---------- Types de congés ----------
create table if not exists public.leave_types (
  code text primary key,
  label text not null,
  unit text not null default 'jours' check (unit in ('jours','heures')),
  has_counter boolean not null default true,      -- solde annuel suivi
  deducts_overtime boolean not null default false, -- débite le compteur d'heures sup.
  color text not null default '#95C11F',
  sort int not null default 10,
  active boolean not null default true
);
insert into public.leave_types (code, label, unit, has_counter, deducts_overtime, color, sort) values
  ('conge','Congé annuel','jours',true,false,'#95C11F',1),
  ('recuperation','Récupération (heures sup.)','heures',false,true,'#F18E15',2),
  ('maladie','Maladie','jours',false,false,'#c8382c',3),
  ('autre','Autre absence','jours',false,false,'#77716d',9)
on conflict (code) do nothing;

-- ---------- Demandes : type libre + quantité ----------
alter table public.leave_requests alter column type drop default;
alter table public.leave_requests alter column type type text using type::text;
alter table public.leave_requests alter column type set default 'conge';
do $$ begin
  alter table public.leave_requests add constraint leave_requests_type_fk
    foreign key (type) references public.leave_types(code) on update cascade;
exception when duplicate_object then null; end $$;
alter table public.leave_requests add column if not exists amount numeric(6,2);

-- Jours ouvrables (lundi à vendredi) entre deux dates incluses
create or replace function public.business_days(d1 date, d2 date) returns int
language sql immutable as $$
  select count(*)::int from generate_series(d1, d2, interval '1 day') g where extract(isodow from g) < 6
$$;

update public.leave_requests r set amount = case when t.unit = 'heures' then coalesce(r.hours, 0)
  else public.business_days(r.start_date, r.end_date) end
from public.leave_types t where t.code = r.type and r.amount is null;

-- ---------- Allocations annuelles par collaborateur ----------
create table if not exists public.leave_allocations (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  type_code text not null references public.leave_types(code) on update cascade on delete cascade,
  year int not null,
  amount numeric(6,2) not null default 0,
  note text,
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  unique (user_id, type_code, year)
);

-- ---------- Débit heures sup. selon le type ----------
create or replace function public.leave_overtime_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare ded boolean; qty numeric;
begin
  select deducts_overtime into ded from leave_types where code = new.type;
  qty := coalesce(new.amount, new.hours, 0);
  -- Toute modification d'une demande approuvée : on recalcule le mouvement
  delete from overtime_adjustments where leave_request_id = new.id;
  if coalesce(ded, false) and new.status = 'approuvee' and qty > 0 then
    insert into overtime_adjustments (user_id, hours, reason, leave_request_id, created_by)
    values (new.user_id, -qty, 'Récupération du ' || to_char(new.start_date,'DD/MM/YYYY'), new.id, auth.uid());
  end if;
  return new;
end $$;

drop trigger if exists leave_overtime on public.leave_requests;
create trigger leave_overtime after update on public.leave_requests
  for each row execute function public.leave_overtime_sync();

-- ---------- Sécurité ----------
alter table public.leave_types enable row level security;
alter table public.leave_allocations enable row level security;

drop policy if exists lt_sel on public.leave_types;
drop policy if exists lt_all on public.leave_types;
create policy lt_sel on public.leave_types for select to authenticated using (true);
create policy lt_all on public.leave_types for all to authenticated using (is_admin()) with check (is_admin());

drop policy if exists la_sel on public.leave_allocations;
drop policy if exists la_all on public.leave_allocations;
create policy la_sel on public.leave_allocations for select to authenticated using (user_id = auth.uid() or is_staff());
create policy la_all on public.leave_allocations for all to authenticated using (is_staff()) with check (is_staff());

-- Admin/RH : correction et suppression des mouvements d'heures sup.
drop policy if exists oa_upd on public.overtime_adjustments;
drop policy if exists oa_del on public.overtime_adjustments;
create policy oa_upd on public.overtime_adjustments for update to authenticated using (is_staff()) with check (is_staff());
create policy oa_del on public.overtime_adjustments for delete to authenticated using (is_staff());

-- =====================================================================
-- Migration 004 : admin ET RH peuvent créer / modifier les types de congés
-- =====================================================================
drop policy if exists lt_all on public.leave_types;
create policy lt_all on public.leave_types for all to authenticated using (is_staff()) with check (is_staff());

-- =====================================================================
-- Migration 005 : correction des pointages par admin / RH, avec traçabilité
-- =====================================================================
alter table public.time_entries add column if not exists edited_by uuid references public.profiles(id) on delete set null;
alter table public.time_entries add column if not exists edited_at timestamptz;
alter table public.time_entries add column if not exists edit_reason text;

-- Verrouillage après signature (sauf admin/RH) + trace automatique des corrections
create or replace function public.lock_signed_entries() returns trigger
language plpgsql security definer set search_path = public as $$
declare signed boolean;
begin
  signed := exists(select 1 from day_reports d
    where d.mission_id = coalesce(new.mission_id, old.mission_id)
      and d.work_date = coalesce(new.work_date, old.work_date));
  if signed and not is_staff() then
    raise exception 'Journée déjà signée par le client : pointage verrouillé';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  new.updated_at := now();
  -- Pointage saisi ou corrigé par quelqu'un d'autre que le travailleur
  if auth.uid() is not null and auth.uid() <> new.user_id then
    new.edited_by := auth.uid();
    new.edited_at := now();
    if signed and coalesce(trim(new.edit_reason), '') = '' then
      raise exception 'Motif obligatoire pour corriger une journée signée';
    end if;
  end if;
  return new;
end $$;

-- =====================================================================
-- Migration 006 : sauvegardes CSV (manuelle et hebdomadaire automatique)
-- Remplacer CLE_ANON_LEGACY par la clé "anon" (Settings > API Keys > Legacy) avant exécution.
-- =====================================================================

-- Espace de stockage privé des archives (lecture réservée à l'administrateur)
insert into storage.buckets (id, name, public) values ('backups', 'backups', false) on conflict do nothing;
drop policy if exists bk_read on storage.objects;
create policy bk_read on storage.objects for select to authenticated
  using (bucket_id = 'backups' and is_admin());

-- Export lisible des prestations (noms en clair)
create or replace view public.export_prestations with (security_invoker = true) as
select t.work_date as date, p.full_name as collaborateur, m.id as chantier_id, m.title as chantier, c.name as client,
  to_char(t.workshop_arrival at time zone 'Europe/Brussels', 'HH24:MI') as arrivee_atelier,
  to_char(t.site_arrival at time zone 'Europe/Brussels', 'HH24:MI') as arrivee_chantier,
  to_char(t.site_end at time zone 'Europe/Brussels', 'HH24:MI') as fin_chantier,
  round((extract(epoch from (t.site_arrival - t.workshop_arrival)) / 3600)::numeric, 2) as trajet_h,
  round((extract(epoch from (t.site_end - t.site_arrival)) / 3600)::numeric, 2) as chantier_h,
  round((extract(epoch from (t.site_end - t.workshop_arrival)) / 3600)::numeric, 2) as total_h,
  t.note, t.technical_note as remarque_technique, t.exclusion_note as exclusion,
  e.full_name as corrige_par, t.edit_reason as motif_correction
from public.time_entries t
join public.profiles p on p.id = t.user_id
join public.missions m on m.id = t.mission_id
left join public.clients c on c.id = m.client_id
left join public.profiles e on e.id = t.edited_by
order by t.work_date, p.full_name;

-- Secret partagé entre la tâche planifiée et la fonction (stocké chiffré dans Vault)
do $$ begin
  if not exists (select 1 from vault.secrets where name = 'mm_backup_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 'mm_backup_secret', 'Sauvegarde hebdomadaire MM');
  end if;
end $$;

create or replace function public.check_backup_secret(s text) returns boolean
language sql stable security definer set search_path = public, vault as $$
  select exists(select 1 from vault.decrypted_secrets where name = 'mm_backup_secret' and decrypted_secret = s)
$$;
revoke all on function public.check_backup_secret(text) from public, anon, authenticated;
grant execute on function public.check_backup_secret(text) to service_role;

-- Tâche planifiée : chaque lundi à 02:00 UTC (03:00 ou 04:00 heure belge)
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

do $$ begin perform cron.unschedule('mm-sauvegarde-hebdo'); exception when others then null; end $$;
select cron.schedule('mm-sauvegarde-hebdo', '0 2 * * 1', $job$
  select net.http_post(
    url := 'https://hewmclzsohtrneywqwvw.supabase.co/functions/v1/backup',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer CLE_ANON_LEGACY',
      'x-backup-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'mm_backup_secret')),
    body := '{"source":"cron"}'::jsonb,
    timeout_milliseconds := 120000)
$job$);

-- Migration 007 : messagerie (adresse d'expédition et adresse de réponse)
alter table public.settings add column if not exists mail_from text;
alter table public.settings add column if not exists reply_to text;
update public.settings set reply_to = 'monsieur.marechal@proton.me' where id = 1 and reply_to is null;

-- Migration 008 : adresse de réponse affichée aux clients
update public.settings set reply_to = 'info@monsieurmarechal.be' where id = 1;

-- =====================================================================
-- Migration 009 : listes à cocher (fournitures et outillage) par chantier
-- Ré-exécutable. Aucune donnée existante n'est supprimée.
-- =====================================================================
create table if not exists public.mission_items (
  id bigint generated always as identity primary key,
  mission_id bigint not null references public.missions(id) on delete cascade,
  kind text not null check (kind in ('fourniture','outillage')),
  label text not null,
  sort int not null default 0,
  ready_by uuid references public.profiles(id) on delete set null,
  ready_at timestamptz,
  loaded_by uuid references public.profiles(id) on delete set null,
  loaded_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_items_mission on public.mission_items(mission_id, kind, sort);

-- Même suivi pour les outils du magasin central
alter table public.mission_tools add column if not exists ready_by uuid references public.profiles(id) on delete set null;
alter table public.mission_tools add column if not exists ready_at timestamptz;
alter table public.mission_tools add column if not exists loaded_by uuid references public.profiles(id) on delete set null;
alter table public.mission_tools add column if not exists loaded_at timestamptz;

alter table public.mission_items enable row level security;
revoke all on public.mission_items from anon;
grant select, insert, update, delete on public.mission_items to authenticated;
grant all on public.mission_items to service_role;

drop policy if exists mi_sel on public.mission_items;
drop policy if exists mi_all on public.mission_items;
-- Lecture : admin/RH et équipe du chantier. Contenu des listes : admin/RH uniquement.
create policy mi_sel on public.mission_items for select to authenticated using (is_staff() or is_member(mission_id));
create policy mi_all on public.mission_items for all to authenticated using (is_staff()) with check (is_staff());

-- Cocher / décocher : admin/RH et équipe du chantier, sans pouvoir modifier autre chose.
-- « Chargé » coche aussi « Prêt » ; décocher « Prêt » décoche « Chargé ».
create or replace function public.check_mission_item(p_mission bigint, p_source text, p_ref bigint, p_step text, p_on boolean)
returns void language plpgsql security definer set search_path = public as $$
declare tbl text; key text; n int;
begin
  if not (is_staff() or coalesce(is_member(p_mission), false)) then raise exception 'Accès refusé'; end if;
  if p_step is null or p_step not in ('ready','loaded') or p_on is null then raise exception 'Étape inconnue'; end if;
  if p_source = 'item' then tbl := 'mission_items'; key := 'id';
  elsif p_source = 'tool' then tbl := 'mission_tools'; key := 'tool_id';
  else raise exception 'Liste inconnue'; end if;

  if p_on then
    execute format('update %I set ready_by = coalesce(ready_by, $3), ready_at = coalesce(ready_at, now())%s where mission_id = $1 and %I = $2',
      tbl, case when p_step = 'loaded' then ', loaded_by = $3, loaded_at = now()' else '' end, key)
      using p_mission, p_ref, auth.uid();
  else
    execute format('update %I set loaded_by = null, loaded_at = null%s where mission_id = $1 and %I = $2',
      tbl, case when p_step = 'ready' then ', ready_by = null, ready_at = null' else '' end, key)
      using p_mission, p_ref;
  end if;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'Article introuvable : actualisez la page'; end if;
end $$;
revoke all on function public.check_mission_item(bigint, text, bigint, text, boolean) from public, anon;
grant execute on function public.check_mission_item(bigint, text, bigint, text, boolean) to authenticated;

notify pgrst, 'reload schema';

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
