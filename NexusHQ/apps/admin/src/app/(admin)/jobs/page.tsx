import JobRadar, { type JobRow, type RunRow } from "@/components/JobRadar";
import { requireAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { istDay, WORKER_ONLINE_MS } from "@nexushq/shared";

export const metadata = { title: "Job radar" };

// Upwork cockpit → Job radar: press Find jobs, then review every job the pipeline saw, grouped by the stage it reached.
export default async function JobsPage() {
  await requireAdmin();
  const supabase = await createClient();
  const load = () => Promise.all([
    supabase.from("jobs").select("id, upwork_id, title, url, summary, detail, stage, reason, score, rank, suggested_bid, draft, assessment, stats, stats_at, found_at")
      .order("found_at", { ascending: false }).limit(400),
    supabase.from("job_runs").select("*").order("started_at", { ascending: false }).limit(5),
    supabase.from("worker_status").select("last_seen_at").eq("id", 1).maybeSingle(),
    supabase.from("commands").select("kind, payload, status").in("status", ["queued", "running"]).in("kind", ["run_now", "draft_job", "refresh_job_stats"]),
    supabase.from("commands").select("id, payload, status, error, result").eq("kind", "draft_job")
      .not("payload->>job_url", "is", null).order("created_at", { ascending: false }).limit(5),
  ]);
  let result: Awaited<ReturnType<typeof load>> | null = null;
  let failure: unknown;
  // Reads are safe to retry once. Rebuild the queries so each attempt makes a fresh request.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      result = await load();
      const errors = result.flatMap((r) => r.error ? [r.error] : []);
      failure = errors.length ? errors : undefined;
      if (!errors.some((e) => /fetch failed|network|timeout|timed out|ECONNRESET|socket/i.test(e.message))) break;
    } catch (error) {
      result = null;
      failure = error;
      if (!/fetch failed|network|timeout|timed out|ECONNRESET|socket/i.test(String(error))) break;
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!result) {
    console.error("Job Radar data load failed", failure);
    return <JobRadar jobs={[]} runs={[]} pending={[]} online={false} needsMigration={false} loadError />;
  }
  const [jobs, runs, status, pending, manualRequests] = result;
  const missing = [jobs, runs].some((r) => r.error && ["42P01", "PGRST205"].includes(r.error.code));
  const loadError = result.some((r) => r.error && !(missing && (r === jobs || r === runs) &&
    ["42P01", "PGRST205"].includes(r.error.code)));
  if (loadError) console.error("Job Radar data load failed", failure);
  const lastSeen = status.data?.last_seen_at;
  // Niche trial strip: optional; a missing ledger table (migration not applied) just hides the Connects figure.
  const [{ data: search }, { data: ledger }] = await Promise.all([
    supabase.from("agent_settings").select("options").eq("agent", "search").maybeSingle(),
    supabase.from("connects_ledger" as never).select("spent, complete, last_read_at, first_read_at").eq("day", istDay()).maybeSingle(),
  ]);
  const opts = (search?.options ?? {}) as { trialStartedAt?: string; maxBaseConnects?: number };
  const trial = opts.trialStartedAt ? {
    startedAt: opts.trialStartedAt, daily: 30,
    ledger: (ledger as { spent: number; complete: boolean; first_read_at: string } | null) ?? null,
  } : null;
  return (
    <JobRadar
      trial={trial}
      jobs={(jobs.data ?? []) as unknown as JobRow[]}
      runs={(runs.data ?? []) as unknown as RunRow[]}
      pending={(pending.data ?? []) as { kind: string; payload: Record<string, unknown>; status: string }[]}
      manualRequests={manualRequests.data ?? []}
      online={!!lastSeen && Date.now() - new Date(lastSeen).getTime() < WORKER_ONLINE_MS}
      needsMigration={missing}
      loadError={loadError}
    />
  );
}
