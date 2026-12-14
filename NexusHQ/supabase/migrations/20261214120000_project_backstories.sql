-- Private project backstory for the Writer agent: the real story behind a project (what was messy, what you untangled,
-- what only you know). Kept in its own admin-only table because the public site reads projects with select=*, so a
-- column on projects would be served to every visitor.
create table public.project_backstories (
  project_id uuid primary key references public.projects (id) on delete cascade,
  backstory  text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.project_backstories enable row level security;
revoke all on public.project_backstories from anon;
grant select, insert, update, delete on public.project_backstories to authenticated;
create policy "admin manages" on public.project_backstories for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
