alter table public.adora_order_echo_inbox add column label_removal_attempted_at timestamptz;

-- Retain the original failure, order linkage, claim evidence, and carrier markers.
update public.adora_order_echo_inbox set state = 'review'
where state in ('received', 'processing', 'retry');

update public.adora_order_echo_inbox e
set label_removal_attempted_at = coalesce(e.finished_at, now())
where e.label_id is not null and e.label_removed_at is null and (
  (e.failure_stage = 'label_cleanup' and e.reason is not null) or exists (
    select 1 from public.adora_order_echo_inbox failed
    where failed.page_id = e.page_id and failed.psid = e.psid and (
      (failed.result->>'cancelledSaleMid' = e.mid and failed.failure_stage = 'label_cleanup')
      or (failed.sent_at > e.sent_at and failed.failure_stage = 'old_label')
    ) and failed.reason is not null
  )
);

-- For legacy deliveries missing a timestamp, keep the first-observation rule.
update public.adora_order_echo_inbox e set completed_seen_at = now()
from public.orders o where o.id = e.order_id and o.status = 'delivered'
  and e.label_id is not null and e.label_removed_at is null and e.completed_seen_at is null;

update public.adora_telegram_outbox
set status = case when status = 'sending' then 'unknown' else 'rejected' end,
    last_error = coalesce(last_error, 'TELEGRAM_LEGACY_ATTEMPT_RETIRED')
where status in ('pending', 'retry', 'sending');

revoke execute on function public.adora_claim_echo(text,text) from service_role;
revoke execute on function public.adora_claim_telegram_alert(text,text) from service_role;

create function public.adora_claim_echo_once(p_page text, p_psid text, p_mid text)
returns setof public.adora_order_echo_inbox
language plpgsql security invoker set search_path = '' as $$
declare busy boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_page || ':' || p_psid, 0));
  select exists (
    select 1 from public.adora_order_echo_inbox e
    where e.page_id = p_page and e.psid = p_psid and e.mid <> p_mid
      and e.state = 'processing' and e.claimed_at > now() - interval '5 minutes'
  ) into busy;
  return query
  update public.adora_order_echo_inbox e set
    state = case when busy then 'review' else 'processing' end,
    claim_token = case when busy then null else gen_random_uuid() end,
    claimed_at = now(),
    finished_at = case when busy then now() else null end,
    attempts = 1,
    failure_stage = case when busy then 'claim' else null end,
    reason = case when busy then 'CONVERSATION_ALREADY_PROCESSING' else null end
  where e.page_id = p_page and e.psid = p_psid and e.mid = p_mid
    and e.state = 'received' and e.attempts = 0
  returning e.*;
end;
$$;

create function public.adora_reserve_label_removal(p_page text, p_psid text, p_mid text)
returns boolean language sql security invoker set search_path = '' as $$
  with reserved as (
    update public.adora_order_echo_inbox e set label_removal_attempted_at = now()
    where e.page_id = p_page and e.psid = p_psid and e.mid = p_mid
      and e.label_id is not null and e.label_removed_at is null and e.label_removal_attempted_at is null
    returning 1
  )
  select exists(select from reserved);
$$;

create or replace function adora_echo_internal.queue_telegram_problem()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.reason is not null and new.failure_stage is not null
     and (new.state = 'review' or new.failure_stage = 'label_cleanup') then
    insert into public.adora_telegram_outbox (page_id, psid, mid, stage, problem, reason)
    values (new.page_id, new.psid, new.mid, new.failure_stage, new.reason, new.reason)
    on conflict (page_id, mid, stage, problem) do nothing;
  end if;
  return new;
exception when others then
  raise warning 'ADORA_TELEGRAM_OUTBOX_ENQUEUE_FAILED';
  return new;
end;
$$;

create function public.adora_claim_telegram_alert_once(p_page text, p_psid text, p_mid text, p_stage text, p_reason text)
returns table (
  id uuid, claim_token uuid, stage text, reason text, event_sent_at timestamptz,
  classification jsonb, order_created boolean, order_code text
) language sql security invoker set search_path = '' as $$
  with claimed as (
    update public.adora_telegram_outbox q
    set status = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = 1
    where q.page_id = p_page and q.psid = p_psid and q.mid = p_mid and q.stage = p_stage
      and q.problem = p_reason and q.reason = p_reason and q.status = 'pending' and q.attempts = 0
    returning q.*
  )
  select q.id, q.claim_token, q.stage, q.reason, e.sent_at, e.classification,
    e.order_id is not null or e.purged_order_id is not null or coalesce(e.result ? 'cancelledSaleMid', false),
    coalesce(o.order_code, e.purged_order_code, e.result->>'orderCode')
  from claimed q
  join public.adora_order_echo_inbox e on e.page_id = q.page_id and e.mid = q.mid and e.psid = q.psid
  left join public.orders o on o.id = e.order_id;
$$;

revoke all on function public.adora_claim_echo_once(text,text,text) from public, anon, authenticated;
revoke all on function public.adora_reserve_label_removal(text,text,text) from public, anon, authenticated;
revoke all on function public.adora_claim_telegram_alert_once(text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.adora_claim_echo_once(text,text,text) to service_role;
grant execute on function public.adora_reserve_label_removal(text,text,text) to service_role;
grant execute on function public.adora_claim_telegram_alert_once(text,text,text,text,text) to service_role;
