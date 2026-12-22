-- A logical search can span multiple worker run attempts.
alter table public.job_runs add column scout_session_id uuid;
alter table public.job_runs add column scout_scope text;
create index job_runs_scout_session_idx on public.job_runs(scout_session_id);
create index job_runs_scout_scope_idx on public.job_runs(scout_scope, started_at desc);
create table public.scout_session_scratchpad (
  session_id uuid not null,
  section text not null,
  body text not null default '',
  updated_at timestamptz not null default now(),
  primary key(session_id, section)
);
alter table public.scout_session_scratchpad enable row level security;
revoke all on public.scout_session_scratchpad from anon;
grant select, insert, update, delete on public.scout_session_scratchpad to authenticated;
create policy scout_scratchpad_admin on public.scout_session_scratchpad for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy scout_scratchpad_worker on public.scout_session_scratchpad for all to authenticated using ((select public.is_worker())) with check ((select public.is_worker()));
