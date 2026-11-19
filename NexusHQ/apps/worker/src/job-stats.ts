// "Compare competition" (Job radar button): re-reads live Upwork stats for the jobs the admin has on screen, saves them
// on each job row (jobs.stats) and ranks the batch against itself. Read-only on Upwork; nothing is filtered or dropped,
// the admin simply re-sorts the list best -> worst. Runs only when the button is pressed.
import type { SupabaseClient } from "@supabase/supabase-js";
import { UPWORK_READ_TOOLS, UPWORK_WRITE_TOOLS, rankByCompetition, type AgentConfig, type JobStats } from "@nexushq/shared";
import { loadAgentConfigs, runAgent } from "./agents.ts";
import { TOOLS_ONLY, UNTRUSTED, num, obj, str, bool, withRules } from "./pipeline.ts";

const MAX_JOBS = 60;
// Upwork throttles job-detail opens ("JOB_BROWSE_COOLDOWN"), so jobs go through in small sequential batches.
const BATCH = 4;

const STATS_SCHEMA = obj({
  jobs: { type: "array", items: obj({
    id: str, closed: bool, proposals: num, proposals_tier: str, invites_sent: num, interviewing: num, offered: num, hired: num,
    bid_avg: num, bid_min: num, bid_max: num, client_hire_rate: num, client_feedback: num, client_spend: num,
  }) },
});

type Out = {
  id: string; closed: boolean; proposals: number; proposals_tier: string; invites_sent: number; interviewing: number; offered: number;
  hired: number; bid_avg: number; bid_min: number; bid_max: number; client_hire_rate: number; client_feedback: number; client_spend: number;
};

const known = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null);

function statsPrompt(jobs: { upwork_id: string; title: string }[]) {
  return `You read live competition stats for Upwork jobs. Use only the read-only Upwork tools. ${TOOLS_ONLY}
Call list_accounts once and use the Freelancer org_uid. Then, for EACH job below, in order:
1. find_jobs action "get" with params {"id": "<job id>"}. From it take:
   - invites_sent, interviewing (totalInvitedToInterview), offered (totalOffered), hired (totalHired) from activityStat.jobActivity;
   - bid_avg, bid_min, bid_max from activityStat.applicationsBidStats (rawValue numbers);
   - client_hire_rate (client_record.hire_rate_percent), client_feedback (client_record.feedback_score), client_spend
     (client_record.spend_total as a plain number of dollars);
   - closed: true if workFlowState.status is not ACTIVE, or the job cannot be opened because it was removed or filled.
2. find_jobs action "search" with params {"query": "<the job title>", "limit": 10, "sort": "recency"}. If the job id appears in the
   results, take its exact proposal_count (Freelancer Plus) as proposals, and its proposals_tier text; otherwise proposals -1 and "".
If a call is refused with JOB_BROWSE_COOLDOWN or a 403, wait by moving on to the next job and retry the failed job last, once.
Return one entry per job, id exactly as given. Unknown numbers are -1; unknown text is "". Never invent a number.
${UNTRUSTED}

## Jobs
${jobs.map((j) => `- id ${j.upwork_id}: ${j.title}`).join("\n")}`;
}

function cfgWithUpwork(configs: AgentConfig[]): AgentConfig {
  const cfg = configs.find((c) => c.agent === "search");
  if (!cfg) throw new Error("No settings for the Search agent. Pick a provider in AI agents.");
  if (cfg.provider === "codex_cli") throw new Error("Codex can't use Upwork tools. Set the Search agent to Claude Code or Antigravity.");
  return { ...cfg, fallback: null, mcp: { server: "upwork", allow: UPWORK_READ_TOOLS, deny: UPWORK_WRITE_TOOLS } };
}

export async function refreshJobStats(supabase: SupabaseClient, jobIds: string[]) {
  const ids = [...new Set(jobIds)].slice(0, MAX_JOBS);
  if (!ids.length) throw new Error("No jobs to compare.");
  const { data: rows, error } = await supabase.from("jobs").select("id, upwork_id, title").in("id", ids);
  if (error) throw new Error(`Reading jobs failed: ${error.message}`);
  if (!rows?.length) throw new Error("None of these jobs exist any more.");
  const cfg = cfgWithUpwork(await loadAgentConfigs(supabase));
  const byUpworkId = new Map(rows.map((r) => [String(r.upwork_id).replace(/^~/, ""), r]));
  const fresh: { id: string; stats: JobStats }[] = [];
  const failed: string[] = [];
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    try {
      const res = (await runAgent<{ jobs: Out[] }>(cfg, withRules(statsPrompt(batch), cfg), STATS_SCHEMA)).data;
      for (const o of res.jobs) {
        const row = byUpworkId.get(String(o.id).replace(/^~/, ""));
        if (!row || fresh.some((f) => f.id === row.id)) continue;
        fresh.push({ id: row.id, stats: {
          proposals: known(o.proposals), proposals_tier: o.proposals_tier || null, invites_sent: known(o.invites_sent),
          interviewing: known(o.interviewing), offered: known(o.offered), hired: known(o.hired),
          bid_avg: known(o.bid_avg), bid_min: known(o.bid_min), bid_max: known(o.bid_max),
          client_hire_rate: known(o.client_hire_rate), client_feedback: known(o.client_feedback), client_spend: known(o.client_spend),
          closed: !!o.closed, checked_at: new Date().toISOString(),
        } });
      }
      for (const r of batch) if (!fresh.some((f) => f.id === r.id)) failed.push(r.title);
    } catch (e) {
      failed.push(...batch.map((r) => r.title));
      if (!fresh.length && i + BATCH >= rows.length) throw e;
    }
  }
  if (!fresh.length) throw new Error("Upwork returned no stats for these jobs. Check the Upwork connection and try again.");
  // Rank this batch against itself, then save every job's stats with its rank.
  const ranked = rankByCompetition(fresh);
  const now = new Date().toISOString();
  for (const [id, stats] of ranked) {
    const { error: upErr } = await supabase.from("jobs").update({ stats, stats_at: now }).eq("id", id);
    if (upErr) throw new Error(`Saving stats failed: ${upErr.message}`);
  }
  return { compared: ranked.size, failed: failed.length, failed_titles: failed.slice(0, 10) };
}
