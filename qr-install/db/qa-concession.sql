begin;
alter table public.qa_calls
 add column concession_id bigint references public.concessions(id),
 add column review jsonb not null default '{}',
 add column review_version integer not null default 0,
 add column review_stage text not null default 'HOLD';

create function public.save_expiry_review(p_call bigint,p_version integer,p_review jsonb,p_action text)
returns bigint language plpgsql security definer set search_path='' as $$
declare c public.qa_calls; b public.batches; ref bigint; qty integer;
  kind text:=p_review->>'date_type'; owner_state text:=p_review->>'customer_approval';
  note text; actor uuid:=auth.uid();
begin
 if not exists(select 1 from public.profiles where user_id=actor and (role='qa' or (role='qa_manager' and p_action='HOLD'))) then raise exception 'QA sign-in required'; end if;
 select * into c from public.qa_calls where id=p_call and (responder=actor or (review->>'needs_qa_signoff'='true' and exists(select 1 from public.profiles where user_id=actor and role='qa'))) for update;
 if not found then raise exception 'Claim the QA call first'; end if;
 if c.review_version is distinct from p_version then raise exception 'Review changed. Reopen the form.'; end if;
 if c.review_stage in ('USE','DISPOSED') then raise exception 'Review is closed'; end if;
 select * into strict b from public.batches where id=c.batch_id for update;
 if b.expiry_date is distinct from c.expiry_date or b.expiry_date >= (now() at time zone 'Europe/London')::date then raise exception 'Batch expiry changed'; end if;
 if c.review_stage='DISPOSAL' then
  if p_action is distinct from 'DISPOSED' then raise exception 'Disposal already authorised'; end if;
  qty:=(c.review->>'quantity')::integer;
  if (p_review->>'discarded')::integer is distinct from qty then raise exception 'Confirm the actual quantity discarded matches the authorised quantity'; end if;
  update public.qa_calls set review_stage='DISPOSED',review_version=review_version+1,
   review=review||jsonb_build_object('discarded',qty,'disposed_by',actor,'disposed_at',now()) where id=c.id;
  perform public.qa_decide_concession(c.concession_id,'THROW_AWAY','Disposal completed');
  return c.concession_id;
 end if;
 if p_action is null or p_action not in ('HOLD','USE','DISPOSAL') or kind is null or kind not in ('Unknown','Use by','Best before')
  or owner_state is null or owner_state not in ('Not assessed','Not required','Awaiting approval','Approved') then raise exception 'Invalid review'; end if;
 qty:=(p_review->>'quantity')::integer;
 if qty is null or qty<1 or qty>b.quantity then raise exception 'Check affected quantity'; end if;
 if nullif(trim(p_review->>'reason'),'') is null then raise exception 'Record the issue'; end if;
 if kind='Unknown' and p_action<>'HOLD' then raise exception 'Identify the date label before deciding'; end if;
 if p_action<>'HOLD' and nullif(trim(p_review->>'evidence'),'') is null then raise exception 'Record the evidence checked'; end if;
 if p_action='USE' and (kind<>'Best before' or owner_state not in ('Not required','Approved')
  or nullif(trim(p_review->>'conditions'),'') is null or p_review->>'eligible' is distinct from 'yes'
  or (owner_state='Approved' and nullif(trim(p_review->>'approval_ref'),'') is null)) then raise exception 'Conditions for release have not been met'; end if;
 ref:=c.concession_id;
 if ref is null then
  insert into public.concessions(batch_id,product_id,quantity,reason,requested_by)
   values(b.id,b.product_id,qty,p_review->>'reason',actor) returning id into ref;
 else
  update public.concessions set quantity=qty,reason=p_review->>'reason' where id=ref and status='PENDING';
  if not found then raise exception 'Concession is closed'; end if;
 end if;
 note:=p_review->>'conditions';
 update public.qa_calls set concession_id=ref,responder=actor,responder_name=(select display_name from public.profiles where user_id=actor),review_version=review_version+1,review_stage=p_action,
  review=jsonb_build_object('date_type',kind,'quantity',qty,'reason',p_review->>'reason','evidence',p_review->>'evidence',
   'eligible',p_review->>'eligible','conditions',note,'customer_approval',owner_state,'approval_ref',p_review->>'approval_ref',
   'needs_qa_signoff',exists(select 1 from public.profiles where user_id=actor and role='qa_manager'),'reviewed_by',actor,'reviewed_at',now()) where id=c.id;
 if p_action='USE' then perform public.qa_decide_concession(ref,'USE',note); end if;
 return ref;
end $$;

-- Also enforce the hold when an older client uses the existing decision RPC.
create function public.guard_expiry_decision() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if new.status='APPROVED_USE' and exists(select 1 from public.batches b where b.id=new.batch_id and b.expiry_date<(now() at time zone 'Europe/London')::date)
 and not exists(select 1 from public.qa_calls c where c.batch_id=new.batch_id and c.concession_id=new.id and c.review_stage='USE'
  and c.expiry_date=(select expiry_date from public.batches where id=new.batch_id)) then raise exception 'Complete the expiry QA review before release'; end if;
 if new.status='APPROVED_THROW_AWAY' and exists(select 1 from public.qa_calls c where c.concession_id=new.id and c.review_stage<>'DISPOSED')
 then raise exception 'Confirm disposal in the expiry QA review'; end if;
 return new;
end $$;
create trigger guard_expiry_decision before insert or update of status on public.concessions for each row execute function public.guard_expiry_decision();
revoke all on function public.save_expiry_review(bigint,integer,jsonb,text),public.guard_expiry_decision() from public,anon;
grant execute on function public.save_expiry_review(bigint,integer,jsonb,text) to authenticated;
commit;
