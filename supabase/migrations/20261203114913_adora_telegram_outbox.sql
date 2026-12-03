create table public.adora_telegram_outbox (
  id uuid primary key default gen_random_uuid(),
  page_id text not null,
  psid text not null,
  mid text not null,
  stage text not null,
  problem text not null,
  reason text not null,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'retry', 'sent', 'rejected', 'unknown')),
  attempts integer not null default 0,
  due_at timestamptz not null default now(),
  claimed_at timestamptz,
  claim_token uuid,
  sent_at timestamptz,
  last_error text,
  rate_limited_until timestamptz,
  telegram_message_id bigint,
  created_at timestamptz not null default now(),
  unique (page_id, mid, stage, problem)
);

alter table public.adora_telegram_outbox enable row level security;
revoke all on public.adora_telegram_outbox from public, anon, authenticated;
grant select, update on public.adora_telegram_outbox to service_role;
create index adora_telegram_due_idx on public.adora_telegram_outbox (page_id, psid, due_at)
  where status in ('pending', 'retry');
create index adora_telegram_claimed_idx on public.adora_telegram_outbox (page_id, psid, claimed_at desc)
  where claimed_at is not null;
create index adora_telegram_cooldown_idx on public.adora_telegram_outbox (page_id, psid, rate_limited_until)
  where rate_limited_until is not null;

create function adora_echo_internal.queue_telegram_problem()
returns trigger language plpgsql security definer set search_path = '' as $$
declare normalized_problem text;
begin
  if new.reason is null or new.failure_stage is null or
     new.reason = 'LIVE_PROCESSING_DISABLED' or
     (new.state not in ('review', 'retry') and new.failure_stage <> 'label_cleanup') then
    return new;
  end if;

  normalized_problem := case
    when new.reason like 'UNEXPECTED_%' then 'UNEXPECTED'
    else regexp_replace(new.reason, '_([0-9][0-9A-Z]{4}|P[0-9]{4})$', '')
  end;
  insert into public.adora_telegram_outbox (page_id, psid, mid, stage, problem, reason)
  values (new.page_id, new.psid, new.mid, new.failure_stage, normalized_problem, new.reason)
  on conflict (page_id, mid, stage, problem) do nothing;
  return new;
exception when others then
  raise warning 'ADORA_TELEGRAM_OUTBOX_ENQUEUE_FAILED';
  return new;
end;
$$;
revoke all on function adora_echo_internal.queue_telegram_problem() from public, anon, authenticated;

create trigger adora_queue_telegram_problem
after update of failure_stage, reason on public.adora_order_echo_inbox
for each row execute function adora_echo_internal.queue_telegram_problem();

create function public.adora_claim_telegram_alert(p_page text, p_psid text)
returns table (
  id uuid, claim_token uuid, attempts integer, stage text, reason text,
  event_sent_at timestamptz, classification jsonb, order_created boolean, order_code text
)
language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('adora-telegram:' || p_page || ':' || p_psid, 0));

  -- An interrupted send may already have reached Telegram.
  update public.adora_telegram_outbox q
  set status = 'unknown', last_error = 'TELEGRAM_INTERRUPTED_SEND', claim_token = null
  where q.page_id = p_page and q.psid = p_psid and q.status = 'sending'
    and q.claimed_at <= now() - interval '1 minute';

  if exists (
    select 1 from public.adora_telegram_outbox q
    where q.page_id = p_page and q.psid = p_psid
      and (q.status = 'sending' or q.claimed_at > now() - interval '1 second' or q.rate_limited_until > now())
  ) then return; end if;

  return query
  with claimed as (
    update public.adora_telegram_outbox q
    set status = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = q.attempts + 1
    where q.id = (
      select candidate.id from public.adora_telegram_outbox candidate
      where candidate.page_id = p_page and candidate.psid = p_psid
        and candidate.status in ('pending', 'retry') and candidate.due_at <= now()
      order by candidate.due_at, candidate.id limit 1 for update skip locked
    )
    returning q.*
  )
  select q.id, q.claim_token, q.attempts, q.stage, q.reason, e.sent_at, e.classification,
    case when e.mid is null then null else e.order_id is not null or e.purged_order_id is not null end,
    coalesce(o.order_code, e.purged_order_code)
  from claimed q
  left join public.adora_order_echo_inbox e on (e.page_id, e.mid) = (q.page_id, q.mid)
  left join public.orders o on o.id = e.order_id;
end;
$$;
revoke all on function public.adora_claim_telegram_alert(text, text) from public, anon, authenticated;
grant execute on function public.adora_claim_telegram_alert(text, text) to service_role;
