-- Job radar "Compare competition": a button on the admin queues refresh_job_stats for the jobs currently on screen.
-- The worker re-reads each job's live Upwork stats (proposal count, hiring activity, bids, client record), stores them here,
-- and ranks the batch against itself. Nothing is filtered out: the list is only re-sorted best -> worst.
alter table public.jobs add column if not exists stats jsonb;
alter table public.jobs add column if not exists stats_at timestamptz;

alter table public.commands drop constraint if exists commands_kind_check;
alter table public.commands add constraint commands_kind_check
  check (kind in (
    'test_agent', 'refresh_models', 'pull_model',
    'run_now', 'pause', 'resume', 'regenerate_draft', 'draft_job',
    'mcp_check', 'mcp_add', 'mcp_login', 'mcp_remove',
    'upwork_sync', 'profile_sync', 'upwork_preview', 'upwork_confirm', 'invitation_draft', 'proposal_prepare',
    'refresh_job_stats'
  ));
