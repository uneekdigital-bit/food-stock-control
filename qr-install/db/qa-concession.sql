begin;
alter table public.qa_calls add column concession_id bigint references public.concessions(id);
create function public.create_expiry_concession(p_call bigint,p_quantity integer,p_reason text)
returns bigint language plpgsql security definer set search_path='' as $$
declare c public.qa_calls; b public.batches; ref bigint;
begin
 if not exists(select 1 from public.profiles where user_id=auth.uid() and role in ('qa','qa_manager')) then raise exception 'QA sign-in required'; end if;
 select * into c from public.qa_calls where id=p_call and responder=auth.uid() for update;
 if not found then raise exception 'Claim the QA call first'; end if;
 if c.concession_id is not null then return c.concession_id; end if;
 select * into b from public.batches where id=c.batch_id for update;
 if not found or b.expiry_date is distinct from c.expiry_date or b.expiry_date >= (now() at time zone 'Europe/London')::date then raise exception 'Batch expiry changed'; end if;
 if p_quantity is null or p_quantity<1 or p_quantity>b.quantity then raise exception 'Check batch quantity'; end if;
 if nullif(trim(p_reason),'') is null then raise exception 'Reason required'; end if;
 insert into public.concessions(batch_id,product_id,quantity,reason,requested_by)
 values(b.id,b.product_id,p_quantity,trim(p_reason),auth.uid()) returning id into ref;
 update public.qa_calls set concession_id=ref where id=c.id;
 return ref;
end $$;
revoke all on function public.create_expiry_concession(bigint,integer,text) from public,anon;
grant execute on function public.create_expiry_concession(bigint,integer,text) to authenticated;
commit;
