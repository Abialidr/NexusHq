-- Gmail watcher (Upwork emails -> priority draft) + Telegram draft alerts.
-- 1) new vault secret names, 2) email_events dedupe log, 3) worker-only enqueue_email_job() RPC.

create or replace function private.agent_secret_names()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['anthropic', 'openai', 'gemini', 'codex',
               'aws_access_key_id', 'aws_secret_access_key', 'aws_session_token', 'aws_region', 'aws_bearer_token_bedrock',
               'vertex_project', 'vertex_region',
               'gmail_client_id', 'gmail_client_secret', 'gmail_refresh_token',
               'telegram_bot_token', 'telegram_chat_id'];
$$;

-- One row per Gmail message already handled, so the 1-2 minute poll never queues the same email twice.
create table public.email_events (
  id               uuid primary key default gen_random_uuid(),
  gmail_message_id text not null unique,
  upwork_job_id    text,
  job_url          text,
  kind             text not null default 'other',   -- invitation | job_alert | other
  subject          text,
  command_id       uuid references public.commands (id) on delete set null,
  created_at       timestamptz not null default now()
);
create index email_events_recent_idx on public.email_events (created_at desc);

alter table public.email_events enable row level security;
grant select on public.email_events to authenticated;
create policy "admin reads" on public.email_events for select to authenticated
  using ((select public.is_admin()));
create policy "worker reads" on public.email_events for select to authenticated
  using ((select public.is_worker()));

-- Records the email and, when it names a job, queues a link-check draft (draft_job + job_url = the fast lane, so it
-- is claimed before everything else). Returns the new command id, or null if the email was already handled.
create or replace function public.enqueue_email_job(p_message_id text, p_kind text, p_subject text, p_job_url text, p_job_id text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event uuid;
  v_cmd   uuid;
begin
  if not public.is_worker() then
    raise exception 'worker only' using errcode = '42501';
  end if;
  insert into public.email_events (gmail_message_id, kind, subject, job_url, upwork_job_id)
  values (p_message_id, coalesce(p_kind, 'other'), left(p_subject, 300), p_job_url, p_job_id)
  on conflict (gmail_message_id) do nothing
  returning id into v_event;
  if v_event is null then
    return null;
  end if;
  if coalesce(p_job_url, '') <> '' then
    insert into public.commands (kind, payload, created_by)
    values ('draft_job', jsonb_build_object('job_url', p_job_url, 'source', 'email'), null)
    returning id into v_cmd;
    update public.email_events set command_id = v_cmd where id = v_event;
  end if;
  return v_cmd;
end;
$$;

-- The admin's "Connect Gmail" flow runs on the admin server and needs the Google OAuth client you saved in the admin,
-- so this one pair (client id + secret) can be read back by an admin. Nothing else in the vault can.
create or replace function public.get_gmail_oauth_client()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_object_agg(substr(d.name, length('nexushq_agent:') + 1), d.decrypted_secret)
      from vault.decrypted_secrets d
     where d.name in ('nexushq_agent:gmail_client_id', 'nexushq_agent:gmail_client_secret')
  ), '{}'::jsonb);
end;
$$;
revoke execute on function public.get_gmail_oauth_client() from public, anon;
grant execute on function public.get_gmail_oauth_client() to authenticated;

revoke execute on function public.enqueue_email_job(text, text, text, text, text) from public, anon;
grant execute on function public.enqueue_email_job(text, text, text, text, text) to authenticated;
