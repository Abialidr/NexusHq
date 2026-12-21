-- Daily Connects spend, estimated from the Upwork Connects balance. Proposals are submitted on upwork.com, so NexusHQ
-- only sees the balance (read by Scout at each Find-jobs session and by "Check Upwork"). One row per India (IST) day.
-- A drop between two readings is spending; a rise (purchase, monthly grant, refund) may hide spending, so the day is
-- then marked incomplete and the worker stops recommending boosts.
create table public.connects_ledger (
  day            date primary key,                 -- calendar day in Asia/Kolkata
  first_balance  int not null,
  last_balance   int not null,
  spent          int not null default 0,
  complete       boolean not null default false,   -- true only when every change today was observed
  first_read_at  timestamptz not null default now(),
  last_read_at   timestamptz not null default now(),
  source         text not null default ''          -- last reader: scout | sync
);

alter table public.connects_ledger enable row level security;
grant select, insert, update on public.connects_ledger to authenticated;
create policy "admin reads ledger" on public.connects_ledger for select to authenticated
  using ((select public.is_admin()));
create policy "worker writes ledger" on public.connects_ledger for all to authenticated
  using ((select public.is_worker())) with check ((select public.is_worker()));

-- Records one balance reading atomically (row lock), so Scout and a sync reading at the same time can't lose spend.
create or replace function public.record_connects_balance(p_balance int, p_source text)
returns public.connects_ledger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  today date := (now() at time zone 'Asia/Kolkata')::date;
  cur public.connects_ledger;
  prev public.connects_ledger;
begin
  if p_balance is null or p_balance < 0 or p_balance > 100000 then
    raise exception 'invalid Connects balance %', p_balance;
  end if;
  select * into cur from public.connects_ledger where day = today for update;
  if not found then
    select * into prev from public.connects_ledger where day < today order by day desc limit 1;
    -- Complete from the start only if nothing changed since yesterday's last reading.
    insert into public.connects_ledger (day, first_balance, last_balance, spent, complete, source)
      values (today, p_balance, p_balance, 0, prev.day is not null and prev.last_balance = p_balance, coalesce(p_source, ''))
      on conflict (day) do nothing;
    select * into cur from public.connects_ledger where day = today for update;
    if cur.first_read_at = cur.last_read_at and cur.last_balance = p_balance then return cur; end if;
  end if;
  update public.connects_ledger set
    spent = spent + greatest(last_balance - p_balance, 0),
    complete = complete and p_balance <= last_balance,
    last_balance = p_balance,
    last_read_at = now(),
    source = coalesce(p_source, '')
  where day = today
  returning * into cur;
  return cur;
end;
$$;
grant execute on function public.record_connects_balance(int, text) to authenticated;
