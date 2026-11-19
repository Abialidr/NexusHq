-- Pasted-link checks ("draft_job" with a job_url) must not wait behind a long Find jobs run.
-- 1) claim_next_command hands link checks out first; 2) claim_fast_command lets a second worker loop take ONLY link checks.
create or replace function public.claim_next_command()
returns setof public.commands
language sql
set search_path = ''
as $$
  update public.commands c
     set status = 'running', claimed_at = now()
   where c.id = (select q.id from public.commands q
                  where q.status = 'queued'
                  order by (q.kind = 'draft_job' and q.payload->>'job_url' is not null) desc, q.created_at
                  for update skip locked
                  limit 1)
  returning c.*;
$$;

create or replace function public.claim_fast_command()
returns setof public.commands
language sql
set search_path = ''
as $$
  update public.commands c
     set status = 'running', claimed_at = now()
   where c.id = (select q.id from public.commands q
                  where q.status = 'queued' and q.kind = 'draft_job' and q.payload->>'job_url' is not null
                  order by q.created_at
                  for update skip locked
                  limit 1)
  returning c.*;
$$;

revoke execute on function public.claim_fast_command() from public, anon;
grant execute on function public.claim_fast_command() to authenticated;
