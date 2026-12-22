-- Individual subscription CLI accounts; credential files stay on the worker.
create table public.cli_accounts (
  id text primary key default gen_random_uuid()::text,
  provider text not null check (provider in ('agy_cli','claude_cli','codex_cli')),
  name text not null check (length(trim(name)) between 1 and 80),
  is_default boolean not null default false,
  enabled boolean not null default true,
  status jsonb not null default '{}',
  created_at timestamptz not null default now(),
  check (provider = 'agy_cli' or is_default),
  check ((is_default and id = provider) or (not is_default and id ~ '^[0-9a-f-]{36}$'))
);
create unique index cli_accounts_default_provider on public.cli_accounts(provider) where is_default;
alter table public.cli_accounts enable row level security;
revoke all on public.cli_accounts from anon;
grant select, insert, update, delete on public.cli_accounts to authenticated;
create policy cli_accounts_admin on public.cli_accounts for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy cli_accounts_worker_read on public.cli_accounts for select to authenticated using ((select public.is_worker()));
create policy cli_accounts_worker_status on public.cli_accounts for update to authenticated using ((select public.is_worker())) with check ((select public.is_worker()));
insert into public.cli_accounts (id, provider, name, is_default) values
 ('agy_cli','agy_cli','Antigravity',true),('claude_cli','claude_cli','Claude Code',true),('codex_cli','codex_cli','Codex',true);

alter table public.agent_settings add column account_id text references public.cli_accounts(id) on delete restrict;
alter table public.agent_settings add column backup_accounts jsonb not null default '[]' check (jsonb_typeof(backup_accounts) = 'array');
update public.agent_settings set account_id = provider where provider in ('agy_cli','claude_cli','codex_cli');
update public.agent_settings
set backup_accounts = jsonb_build_array(fallback || jsonb_build_object('account_id', fallback->>'provider')), fallback = null
where account_id is not null and fallback->>'provider' in ('agy_cli','claude_cli','codex_cli') and fallback->>'provider' <> provider;

-- Worker may publish runtime observations but cannot modify account identity/configuration.
create or replace function private.guard_cli_account_worker_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (select public.is_worker()) and (new.id, new.provider, new.name, new.enabled, new.is_default, new.created_at)
    is distinct from (old.id, old.provider, old.name, old.enabled, old.is_default, old.created_at) then
    raise exception 'Worker may update CLI account status only';
  end if;
  return new;
end;
$$;
create trigger cli_accounts_worker_guard before update on public.cli_accounts
for each row execute function private.guard_cli_account_worker_update();

alter table public.commands drop constraint if exists commands_kind_check;
alter table public.commands add constraint commands_kind_check check (kind in (
 'test_agent','refresh_models','pull_model','run_now','pause','resume','regenerate_draft','draft_job',
 'mcp_check','mcp_add','mcp_login','mcp_remove','upwork_sync','profile_sync','upwork_preview','upwork_confirm',
 'invitation_draft','proposal_prepare','refresh_job_stats','cli_account'
));
