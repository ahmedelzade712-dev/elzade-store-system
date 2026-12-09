-- Reserve a Page label code before its definition is created in Meta.
-- Historical rows remain outside this index unless explicitly reserved by the new worker.
create unique index adora_echo_page_label_reservation_idx
  on public.adora_order_echo_inbox (page_id, label_code)
  where label_code is not null and result ? 'labelAttachment';
