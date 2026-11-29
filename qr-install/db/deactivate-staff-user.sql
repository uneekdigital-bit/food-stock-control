begin;
create table public.staff_deactivations (
 user_id uuid primary key references public.profiles(user_id) on delete cascade,
 deactivated_at timestamptz not null default now(),
 deactivated_by uuid not null
);
alter table public.staff_deactivations enable row level security;
revoke all on public.staff_deactivations from public, anon, authenticated;
grant select on public.staff_deactivations to authenticated;
create policy managers_view_deactivated_staff on public.staff_deactivations for select to authenticated
 using (public.current_user_role()='manager');
create function public.check_food_staff_access() returns void language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from public.staff_deactivations where user_id=auth.uid()) then
  raise insufficient_privilege using message='This staff login has been deactivated';
 end if;
end $$;
create function public.deactivate_staff_user(p_user_id uuid) returns void language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
 if actor is null or actor=p_user_id then raise exception 'Choose another staff account'; end if;
 perform 1 from public.profiles where user_id in (actor,p_user_id) order by user_id for update;
 if not exists(select 1 from public.profiles where user_id=actor and role='manager') or exists(select 1 from public.staff_deactivations where user_id=actor) then raise exception 'Active manager required'; end if;
 if not exists(select 1 from public.profiles where user_id=p_user_id) then raise exception 'Staff account not found'; end if;
 update auth.users set banned_until='9999-12-31 UTC',updated_at=now() where id=p_user_id and lower(split_part(email,'@',2))='staff.foodstock.app';
 if not found then raise exception 'Only Food Stock staff accounts can be deactivated'; end if;
 insert into public.staff_deactivations(user_id,deactivated_by) values(p_user_id,actor) on conflict do nothing;
 delete from auth.sessions where user_id=p_user_id;
 delete from public.qa_push_devices where owner_id=p_user_id;
end $$;
revoke all on function public.deactivate_staff_user(uuid) from public,anon;
grant execute on function public.deactivate_staff_user(uuid) to authenticated;
alter role authenticator set pgrst.db_pre_request='public.check_food_staff_access';
notify pgrst,'reload config';
commit;