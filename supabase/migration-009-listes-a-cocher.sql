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
