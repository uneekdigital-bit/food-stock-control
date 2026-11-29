begin;
create or replace function public.delete_staff_user(p_user_id uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
 if actor is null or actor=p_user_id then raise exception 'You cannot delete your own account'; end if;
 -- Lock both profiles in a stable order so two managers cannot remove each other.
 perform 1 from public.profiles where user_id in (actor,p_user_id) order by user_id for update;
 if not exists(select 1 from public.profiles where user_id=actor and role='manager') then raise exception 'Manager access required'; end if;
 if not exists(select 1 from public.profiles where user_id=p_user_id) then raise exception 'Staff account not found'; end if;
 perform 1 from auth.users where id=p_user_id and lower(split_part(email,'@',2))='staff.foodstock.app' for update;
 if not found then raise exception 'Only Food Stock staff logins can be deleted'; end if;
 if exists(select 1 from public.concessions where p_user_id in (requested_by,qa_by,review_by))
 or exists(select 1 from public.qa_calls where p_user_id in (requested_by,responder))
 or exists(select 1 from public.pick_list_items where p_user_id in (picked_by,claimed_by))
 or exists(select 1 from public.pick_lists where created_by=p_user_id)
 or exists(select 1 from public.stock_transactions where user_id=p_user_id)
 or exists(select 1 from public.recipes where created_by=p_user_id)
 or exists(select 1 from public.recipe_runs where created_by=p_user_id)
 then raise exception 'This account has stock, picking or QA records and cannot be permanently deleted.'; end if;
 delete from public.qa_push_devices where owner_id=p_user_id;
 delete from auth.users where id=p_user_id;
end $$;
revoke all on function public.delete_staff_user(uuid) from public,anon;
grant execute on function public.delete_staff_user(uuid) to authenticated;
commit;