"use client";

// Upwork cockpit → Job radar. "Find jobs" queues one pipeline run on the worker (search → gates → rank → drafts);
// every job it saw is listed under the stage it reached, with the reason, score, suggested bid and draft. You decide
// and bid on upwork.com yourself; Bid / Skip here only records what you did.
import { istDay, matchesJobTime } from "@nexushq/shared";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import DatePicker from "react-datepicker";
import JobChat from "@/components/JobChat";
import "react-datepicker/dist/react-datepicker.css";
import "./job-date-range.css";
import Icon from "@/components/Icon";
import { useToast } from "@/components/ui";
import { queueCommand, saveDraft, saveJobOutcome, setJobStage, stopRun } from "@/app/actions";
import { JOB_STAGE_LABEL, TIER_LABELS, type JobAssessment, type JobDetail, type JobDraft, type JobStage, type JobStats, type JobSummary, type SuggestedBid } from "@nexushq/shared";

export interface JobRow {
  id: string; upwork_id: string; title: string; url: string; summary: JobSummary; detail: JobDetail | null; stage: JobStage;
  reason: string; score: number | null; rank: number | null; suggested_bid: SuggestedBid | null; draft: JobDraft | null; found_at: string;
  assessment: JobAssessment | null; stats?: JobStats | null; stats_at?: string | null;
}
export interface RunRow {
  id: string; focus: string; status: "running" | "stopping" | "stopped" | "done" | "error"; counts: Record<string, number>; log: string[];
  error: string | null; started_at: string; finished_at: string | null;
}

type Tab = "shortlisted" | "all" | "gated_out" | "filtered_out" | "bid" | "skipped";
const TABS: { id: Tab; label: string }[] = [
  { id: "shortlisted", label: "Shortlist" }, { id: "all", label: "Found" }, { id: "gated_out", label: "Gated out" },
  { id: "filtered_out", label: "Filtered out" }, { id: "bid", label: "Bid" }, { id: "skipped", label: "Skipped" },
];
const STAGE_CHIP: Record<JobStage, string> = {
  found: "plain", gated_out: "hidden", filtered_out: "hidden", shortlisted: "pub", bid: "label", skipped: "draft",
};

function ago(iso: string | null | undefined) {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(0, s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

const RUN_LABEL: Record<RunRow["status"], string> = {
  running: "Running", stopping: "Stopping…", stopped: "Last run stopped", done: "Last run done", error: "Last run failed",
};

// Tier badge: 1 credible+big, 2 credible+small, 3 new client+big, 4 new client+small (set by the Filter & rank agent).
type Tier = 1 | 2 | 3 | 4;
const TIER_STYLE: Record<Tier, { short: string; bg: string; fg: string }> = {
  1: { short: "T1 · credible · big", bg: "#dbeafe", fg: "#1e3a8a" },
  2: { short: "T2 · credible · small", bg: "#dcfce7", fg: "#14532d" },
  3: { short: "T3 · new client · big", bg: "#fef9c3", fg: "#713f12" },
  4: { short: "T4 · new client · small", bg: "#ffedd5", fg: "#7c2d12" },
};
const tierOf = (j: JobRow): Tier | null => {
  const t = j.assessment?.tier;
  return t === 1 || t === 2 || t === 3 || t === 4 ? t : null;
};
// GOLD = founder + real spend + coverable time zone: the judge (or scout) starts its reason with "GOLD:".
const isGold = (j: JobRow) => /(^|\s)GOLD:/i.test(`${j.assessment?.why ?? ""} ${j.reason ?? ""}`);
function GoldBadge() {
  return <span className="chip plain" title="Gold: founder with real spend in a time zone you cover"
    style={{ background: "linear-gradient(90deg,#fde68a,#f59e0b)", color: "#78350f", borderColor: "transparent", fontWeight: 700 }}>🥇 GOLD</span>;
}
function TierBadge({ tier }: { tier: Tier }) {
  const s = TIER_STYLE[tier];
  return <span className="chip plain" title={TIER_LABELS[tier]} style={{ background: s.bg, color: s.fg, borderColor: "transparent" }}>{s.short}</span>;
}

const money = (n: number | null | undefined) => (n == null ? "?" : `$${Math.round(n).toLocaleString("en-US")}`);
const bidText = (b: SuggestedBid) => `${money(b.amount)}${b.unit === "hour" ? "/hr" : " fixed"}`;

type Trial = { startedAt: string; daily: number; ledger: { spent: number; complete: boolean; first_read_at: string } | null };

// 30-day niche trial: day count, today's Connects (from balance drops) and the funnel from discovered to hired.
function TrialStrip({ trial, jobs }: { trial: Trial; jobs: JobRow[] }) {
  const start = new Date(`${trial.startedAt}T00:00:00+05:30`).getTime();
  const end = start + 30 * 86_400_000;
  const day = Math.floor((Date.now() - start) / 86_400_000) + 1;
  // Compare instants, not strings (found_at is UTC); only the 30 trial days count.
  const inTrial = jobs.filter((j) => { const t = new Date(j.found_at).getTime(); return t >= start && t < end; });
  const opp = (j: JobRow) => j.summary.opportunity;
  const core = inTrial.filter((j) => opp(j)?.niche_fit === "core").length;
  const adjacent = inTrial.filter((j) => opp(j)?.niche_fit === "adjacent").length;
  const goldPlus = inTrial.filter((j) => ["gold", "diamond"].includes(opp(j)?.tier ?? "")).length;
  const overCap = inTrial.filter((j) => opp(j)?.over_cap && !j.draft && j.stage !== "bid" && j.stage !== "skipped").length;
  const connectsOnly = new Set(inTrial.filter((j) => /Connects only/.test(j.reason ?? "")).map((j) => j.id)).size;
  const bids = inTrial.filter((j) => j.stage === "bid");
  const status = (s: string) => bids.filter((j) => j.summary.outcome?.status === s).length;
  const interviews = status("interview") + status("hired");
  const viewed = status("viewed") + interviews;
  // Efficiency only over bids whose Connects are recorded, so unknown spend can't inflate it.
  const costed = bids.filter((j) => j.summary.outcome?.base != null && j.summary.outcome?.boost != null);
  const spent = costed.reduce((n, j) => n + (j.summary.outcome?.base ?? 0) + (j.summary.outcome?.boost ?? 0), 0);
  const costedInterviews = costed.filter((j) => ["interview", "hired"].includes(j.summary.outcome?.status ?? "")).length;
  // Today's spend = max(ledger, manual entries submitted today), same rule as the worker (never the sum).
  const today0 = istDay();
  const manualToday = jobs.filter((j) => j.summary.outcome?.submitted_on === today0)
    .reduce((n, j) => n + (j.summary.outcome?.base ?? 0) + (j.summary.outcome?.boost ?? 0), 0);
  // Boosted vs organic: bids with an unknown boost are left out of both groups.
  const known = bids.filter((j) => j.summary.outcome?.boost != null);
  const rate = (xs: JobRow[]) => xs.length ? `${xs.filter((j) => ["interview", "hired"].includes(j.summary.outcome?.status ?? "")).length}/${xs.length}` : "—";
  const l = trial.ledger;
  const since = l ? ` since ${new Date(l.first_read_at).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST` : "";
  const today = l && l.spent >= manualToday ? `${l.spent}/${trial.daily} Connects today (balance${l.complete ? "" : ", estimate"}${since})`
    : manualToday > 0 ? `${manualToday}/${trial.daily} Connects today (manual entries${l ? `, above balance ${l.spent}` : ""})`
    : l ? `0/${trial.daily} Connects today (balance${since})` : "Connects today: unknown (no balance read yet)";
  return (
    <div className="card card-pad" style={{ fontSize: 13, display: "flex", flexDirection: "column", gap: 4 }}>
      <b>{day > 30 ? "Niche trial ended: review results" : `Niche trial · day ${Math.max(1, day)}/30`} · {today}</b>
      <span>Discovered {inTrial.length} → core {core} (adjacent {adjacent}) → GOLD+ {goldPlus} → bids {bids.length} → viewed {viewed} → interviews {interviews} → hires {status("hired")}</span>
      <span className="faint">Connects-only deferrals {connectsOnly} · over-cap DIAMONDs waiting {overCap} · interviews per 100 Connects {spent ? `${(100 * costedInterviews / spent).toFixed(1)} (${costed.length}/${bids.length} bids costed)` : "—"} · boosted {rate(known.filter((j) => (j.summary.outcome?.boost ?? 0) > 0))} vs organic {rate(known.filter((j) => j.summary.outcome?.boost === 0))}</span>
    </div>
  );
}

export default function JobRadar({ jobs, runs, pending, online, needsMigration, loadError = false, manualRequests = [], trial = null }: {
  trial?: Trial | null;
  jobs: JobRow[]; runs: RunRow[]; pending: { kind: string; payload: Record<string, unknown>; status: string }[];
  manualRequests?: { id: string; payload: unknown; status: string; error: string | null; result: unknown }[];
  online: boolean; needsMigration: boolean; loadError?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [chatJob, setChatJob] = useState<JobRow | null>(null);
  const [tab, setTab] = useState<Tab>("shortlisted");
  const [manualUrl, setManualUrl] = useState("");
  const [manualInstructions, setManualInstructions] = useState("");
  const importing = pending.some((p) => p.kind === "draft_job" && !!p.payload.job_url);
  const [focus, setFocus] = useState("");
  const [draftEditor, setDraftEditor] = useState<string | null>(null);
  const [draftNotes, setDraftNotes] = useState<Record<string, string>>({});
  const [timeField, setTimeField] = useState<"posted" | "found">("posted");
  const [[startDate, endDate], setDateRange] = useState<[Date | null, Date | null]>([null, null]);
  const fromDate = startDate ? `${startDate.getFullYear()}-${String(startDate.getMonth() + 1).padStart(2, "0")}-${String(startDate.getDate()).padStart(2, "0")}` : "";
  const toDate = endDate ? `${endDate.getFullYear()}-${String(endDate.getMonth() + 1).padStart(2, "0")}-${String(endDate.getDate()).padStart(2, "0")}` : "";
  const invalidRange = !!fromDate && !!toDate && fromDate > toDate;
  const window = useMemo(() => {
    const end = toDate ? new Date(`${toDate}T00:00:00`) : null;
    end?.setDate(end.getDate() + 1);
    return { after: fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined, before: end?.toISOString() };
  }, [fromDate, toDate]);
  const timeJobs = useMemo(() => invalidRange ? [] : jobs.filter((j) =>
    matchesJobTime(timeField === "posted" ? j.summary.published_date : j.found_at, window.after, window.before)),
  [jobs, timeField, window, invalidRange]);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const run = runs[0];
  const live = run?.status === "running" || run?.status === "stopping";
  const running = pending.some((p) => p.kind === "run_now") || live;

  // Poll while a run or draft is in flight so progress shows up; slowly otherwise.
  useEffect(() => {
    const t = setInterval(() => { router.refresh(); }, pending.length || live ? 4000 : 30000);
    return () => clearInterval(t);
  }, [pending.length, live, router]);

  const stop = () => start(async () => {
    if (!run) return;
    const r = await stopRun(run.id);
    if (r.ok) { toast("Stopping… the current agent is ended within a few seconds"); router.refresh(); } else toast(r.error);
  });

  const counts = useMemo(() => {
    const c: Record<Tab, number> = { shortlisted: 0, all: timeJobs.length, gated_out: 0, filtered_out: 0, bid: 0, skipped: 0 };
    for (const j of timeJobs) if (j.stage in c) c[j.stage as Tab]++;
    return c;
  }, [timeJobs]);

  const [sortBy, setSortBy] = useState<"default" | "competition" | "tier">("default");
  const [tierFilter, setTierFilter] = useState<"any" | "gold" | "34" | `${Tier}`>("any");
  const [opportunityFilter, setOpportunityFilter] = useState("any");
  const bidOutcomes = jobs.filter((j) => j.stage === "bid").map((j) => j.summary.outcome).filter((o) => o != null);
  const measured = bidOutcomes.filter((o) => o.status !== "unknown" && o.base != null && o.boost != null);
  const connectsSpent = measured.reduce((sum, o) => sum + (o.base ?? 0) + (o.boost ?? 0), 0);
  const interviews = measured.filter((o) => o.status === "interview" || o.status === "hired").length;
  const views = bidOutcomes.filter((o) => ["viewed", "replied", "interview", "hired"].includes(o.status)).length;
  const known = bidOutcomes.filter((o) => o.status !== "unknown").length;
  const hires = bidOutcomes.filter((o) => o.status === "hired").length;
  const list = useMemo(() => {
    let rows = tab === "all" ? timeJobs : timeJobs.filter((j) => j.stage === tab);
    if (tierFilter === "gold") rows = rows.filter(isGold);
    else if (tierFilter !== "any") rows = rows.filter((j) => { const t = tierOf(j); return t != null && tierFilter.includes(String(t)); });
    rows = rows.filter((j) => {
      const o = j.summary.opportunity;
      switch (opportunityFilter) {
        case "diamond": return o?.tier === "diamond";
        case "founder": return o?.client_type === "solo_founder" || o?.client_type === "likely_founder";
        case "cheap": return o?.connects_cost != null && o.connects_cost < 10;
        case "competition": return /^(fewer than 5|5 to 10|10 to 15)$/i.test(o?.proposals ?? "");
        case "fresh": return !!j.summary.published_date && Date.now() - Date.parse(j.summary.published_date) < 30 * 60_000;
        case "proof": return (o?.components.technical_fit ?? 0) >= 20;
        case "watchlist": return o?.tier === "watchlist";
        default: return true;
      }
    });
    // Least competition first: re-sorts only, nothing is hidden. Jobs never compared go last, in their usual order.
    if (sortBy === "competition") return [...rows].sort((a, b) => (b.stats?.competition_score ?? -1) - (a.stats?.competition_score ?? -1));
    // New-client tiers first (4, 3, 2, 1), best fit first within a tier; jobs without a tier go last.
    if (sortBy === "tier") return [...rows].sort((a, b) => ((tierOf(b) ?? 0) - (tierOf(a) ?? 0)) || ((b.score ?? -1) - (a.score ?? -1)));
    // Shortlist best first; everything else newest first.
    return tab === "shortlisted" ? [...rows].sort((a, b) => (b.score ?? -1) - (a.score ?? -1)) : rows;
  }, [timeJobs, tab, sortBy, tierFilter, opportunityFilter]);

  // "Compare competition": the jobs on screen (this tab + date range) get fresh Upwork stats and are ranked against each other.
  const comparing = pending.some((p) => p.kind === "refresh_job_stats");
  const wasComparing = useRef(false);
  useEffect(() => {
    if (wasComparing.current && !comparing) { setSortBy("competition"); toast("Compared. Junk moved to Filtered out; the rest sorted by best chance the client opens your proposal."); }
    wasComparing.current = comparing;
  }, [comparing, toast]);
  const compare = () => start(async () => {
    const ids = list.map((j) => j.id).slice(0, 60);
    if (!ids.length) { toast("No jobs on screen to compare."); return; }
    const r = await queueCommand("refresh_job_stats", { job_ids: ids });
    if (r.ok) { toast(`Reading live Upwork stats for ${ids.length} jobs… this takes a few minutes`); router.refresh(); } else toast(r.error);
  });
  const statsAge = useMemo(() => {
    const at = list.map((j) => j.stats_at).filter((v): v is string => !!v).sort();
    return at.length ? at[at.length - 1] : null;
  }, [list]);

  const findJobs = (fresh = false) => start(async () => {
    if (invalidRange) { toast("The end date must be on or after the start date"); return; }
    const r = await queueCommand("run_now", { focus, fresh,
      ...(timeField === "posted" ? { posted_after: window.after, posted_before: window.before } : {}),
    });
    if (r.ok) { toast("Finding jobs… this takes a few minutes"); router.refresh(); } else toast(r.error);
  });

  const addManualJob = () => start(async () => {
    const r = await queueCommand("draft_job", { job_url: manualUrl, instructions: manualInstructions });
    if (r.ok) {
      setManualUrl(""); setManualInstructions(""); setTab("shortlisted"); setDateRange([null, null]);
      toast("Checking Upwork and preparing your manually selected job…"); router.refresh();
    } else toast(r.error);
  });

  const mark = (id: string, stage: "bid" | "skipped" | "shortlisted", done: string) => start(async () => {
    const r = await setJobStage(id, stage);
    if (r.ok) { toast(done); router.refresh(); } else toast(r.error);
  });

  const draft = (id: string) => start(async () => {
    const r = await queueCommand("draft_job", { job_id: id, instructions: draftNotes[id] ?? "" });
    if (r.ok) { setDraftEditor(null); toast("Writing a draft…"); router.refresh(); } else toast(r.error);
  });

  // Upwork has no saved drafts: this stages the proposal in Upwork inbox → Proposals, where you preview it on Upwork and Confirm.
  const apply = (id: string) => start(async () => {
    const r = await queueCommand("proposal_prepare", { job_id: id });
    if (r.ok) { toast("Preparing the proposal… then open Upwork inbox → Proposals to preview and send"); router.refresh(); } else toast(r.error);
  });

  if (loadError) return (
    <>
      <div className="page-head"><div><div className="kicker">Upwork cockpit</div><h1>Job radar</h1></div></div>
      <div className="notice" role="alert">
        <Icon name="info" />
        <div>
          <b>Job Radar couldn’t load its data.</b>
          <p>Check your connection and try again. This page will also retry automatically.</p>
          <button className="btn sm" onClick={() => router.refresh()}>Retry</button>
        </div>
      </div>
    </>
  );

  return (
    <>
      <div className="page-head">
        <div>
          <div className="kicker">Upwork cockpit</div><h1>Job radar</h1>
          <p>Open a job below to copy its cover letter, bid and screening answers into Upwork.</p>
          <button className="btn sm ghost" onClick={() => router.refresh()}>Refresh drafts</button>
        </div>
        {trial && <TrialStrip trial={trial} jobs={jobs} />}
        {<div className="actions">
          <input className="input" style={{ minWidth: 220 }} placeholder="Focus (optional), e.g. Next.js dashboards" value={focus}
            onChange={(e) => setFocus(e.target.value)} disabled={running} />
          <button className="btn primary" onClick={() => findJobs()} disabled={!online || running || busy || needsMigration || invalidRange}
            title={!online ? "The worker is offline" : running ? "A run is in progress" : ""}>
            <Icon name="search" /> {running ? "Finding jobs…" : "Find jobs"}
          </button>
          <button className="btn" onClick={() => findJobs(true)} disabled={!online || running || busy || needsMigration || invalidRange}>Fresh search</button>
        </div>}
      </div>

      {<div className="card card-pad" style={{ marginBottom: 16 }}>
        <b>Add job by link</b>
        <p className="faint" style={{ fontSize: 13 }}>Paste an Upwork job link to shortlist your own selection and prepare a draft. Existing jobs are reused.</p>
        <form onSubmit={(e) => { e.preventDefault(); addManualJob(); }}>
          <label className="field"><span>Upwork job link</span>
            <input className="input" type="url" required value={manualUrl} maxLength={2000}
              placeholder="https://www.upwork.com/jobs/~…" disabled={busy || importing}
              onChange={(e) => setManualUrl(e.target.value)} />
          </label>
          <label className="field" style={{ marginTop: 10 }}><span>Draft instructions (optional)</span>
            <textarea className="input" rows={2} maxLength={4000} value={manualInstructions} disabled={busy || importing}
              placeholder="What should the AI include or emphasize?" onChange={(e) => setManualInstructions(e.target.value)} />
          </label>
          <button className="btn sm primary" type="submit" style={{ marginTop: 10 }}
            disabled={busy || importing || !online || needsMigration || !manualUrl.trim()}>
            {importing ? "Checking and drafting…" : "Shortlist and draft"}
          </button>
        </form>
        <div aria-live="polite">
          {manualRequests.map((request) => {
            const payload = request.payload as { job_url?: string };
            const result = request.result as { job_id?: string; message?: string } | null;
            return <div key={request.id} style={{ marginTop: 10, fontSize: 13 }}>
              <span className={request.status === "error" ? "err" : "faint"}>
                {request.status === "error" ? request.error || "Import failed. Retry the link." :
                  request.status === "done" ? result?.message || "Job processed" :
                  request.status === "running" ? "Checking Upwork and preparing draft…" : "Queued"}
                {payload.job_url ? ` · ${payload.job_url}` : ""}
              </span>
              {result?.job_id && <button className="btn sm ghost" onClick={() => {
                setTab(result.message === "Already applied on Upwork" ? "all" : "shortlisted");
                setDateRange([null, null]); setOpen(result.job_id!);
              }}>View job</button>}
            </div>;
          })}
        </div>
      </div>}

      {needsMigration && (
        <div className="notice"><Icon name="info" /><div>The Job radar needs new database migrations. Open <a href="/setup">Setup</a>, add a Supabase access token and press Finish.</div></div>
      )}
      {!online && !needsMigration && (
        <div className="notice"><Icon name="info" /><div>The worker on your PC is offline. Start it with <code className="mono">yarn dev</code>; buttons here queue work for it and it picks them up when it is back.</div></div>
      )}

      {run && (
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="row-flex" style={{ flexWrap: "wrap", gap: 10 }}>
            <span className={`chip ${run.status === "done" ? "pub" : run.status === "error" ? "draft" : run.status === "stopped" ? "hidden" : "pending"}`}>
              {RUN_LABEL[run.status]}
            </span>
            {run.status === "running" && (
              <button className="btn sm ghost" disabled={busy} onClick={stop} title="Ends the agent that's running now; jobs not checked yet are marked as such">
                <Icon name="x" /> Stop
              </button>
            )}
            <span className="faint">{ago(run.started_at)}{run.focus ? ` · focus "${run.focus}"` : ""}</span>
            {run.counts?.sessionTarget != null && <span className="chip pub plain">Scout {run.counts.sessionAccepted ?? 0}/{run.counts.sessionTarget}</span>}
            {["found", "new", "gated_out", "filtered_out", "shortlisted", "drafted"].map((k) => run.counts?.[k] != null && (
              <span key={k} className="chip plain">{k.replace("_", " ")} {run.counts[k]}</span>
            ))}
          </div>
          {run.error && <p className="err" style={{ margin: "10px 0 0" }}>{run.error}</p>}
          {run.log?.length > 0 && (
            <details style={{ marginTop: 10 }} open={run.status === "running"}>
              <summary className="faint" style={{ cursor: "pointer", fontSize: 13 }}>Run log</summary>
              <div className="cmd-detail mono" style={{ marginTop: 6 }}>{run.log.slice(-12).join("\n")}</div>
            </details>
          )}
        </div>
      )}

      <div className="card card-pad" style={{ marginBottom: 14 }}>
        <div className="row-flex" style={{ gap: 12, flexWrap: "wrap", alignItems: "end" }}>
          <label className="field">
            <span>Filter by</span>
            <select className="input" value={timeField} onChange={(e) => setTimeField(e.target.value as "posted" | "found")}>
              <option value="posted">Posted on Upwork</option>
              <option value="found">Found by Radar</option>
            </select>
          </label>
          <div className="field job-date-range">
            <label htmlFor="job-date-range">Date range</label>
            <DatePicker
              id="job-date-range"
              selectsRange
              startDate={startDate}
              endDate={endDate}
              onChange={(range) => setDateRange(range)}
              dateFormat="dd MMM yyyy"
              placeholderText="Select date range"
              className="input"
              calendarClassName="job-range-calendar"
              isClearable
              clearButtonTitle="Clear date range"
              ariaLabelClose="Clear date range"
              autoComplete="off"
              strictParsing
              swapRange
              showPopperArrow={false}
            />
          </div>
          <span className="faint" aria-live="polite">{timeJobs.length} of {jobs.length} loaded jobs</span>
          {<button className="btn sm primary" onClick={compare} disabled={!online || comparing || busy || needsMigration || invalidRange || !list.length}
            title={!online ? "The worker is offline" : "Reads live Upwork stats for the jobs shown below. Moves junk to Filtered out (closed or hired, over 70 proposals, or no client invites/interviews 3+ hours after posting) and sorts the rest by best chance the client opens your proposal."}>
            <Icon name="search" /> {comparing ? "Comparing competition…" : `Compare competition (${Math.min(list.length, 60)})`}
          </button>}
          <label className="field">
            <span>Sort by</span>
            <select className="input" value={sortBy} onChange={(e) => setSortBy(e.target.value as "default" | "competition" | "tier")}>
              <option value="default">{tab === "shortlisted" ? "Fit score" : "Newest"}</option>
              <option value="competition">Least competition</option>
              <option value="tier">Tier (new clients first)</option>
            </select>
          </label>
          <label className="field">
            <span>Opportunity</span>
            <select className="input" value={opportunityFilter} onChange={(e) => setOpportunityFilter(e.target.value)}>
              <option value="any">All opportunities</option>
              <option value="diamond">Diamond</option>
              <option value="founder">Founders</option>
              <option value="cheap">Under 10 Connects</option>
              <option value="competition">15 or fewer proposals</option>
              <option value="fresh">Posted within 30 minutes</option>
              <option value="proof">Strong portfolio match</option>
              <option value="watchlist">Watchlist</option>
            </select>
          </label>
          <label className="field">
            <span>Tier</span>
            <select className="input" value={tierFilter} onChange={(e) => setTierFilter(e.target.value as typeof tierFilter)}>
              <option value="any">All tiers</option>
              <option value="gold">🥇 Gold only</option>
              <option value="34">Tier 3 + 4 (new clients)</option>
              <option value="1">Tier 1 · credible, big</option>
              <option value="2">Tier 2 · credible, small</option>
              <option value="3">Tier 3 · new client, big</option>
              <option value="4">Tier 4 · new client, small</option>
            </select>
          </label>
        </div>
        {tab === "bid" && <p className="faint" style={{ fontSize: 13 }}>
          Recorded outcomes {known}/{jobs.filter((j) => j.stage === "bid").length} · Views {views} · Hires {hires} · Measured Connects {connectsSpent} · Interviews per 100 Connects {connectsSpent > 0 ? (100 * interviews / connectsSpent).toFixed(1) : "—"}
        </p>}
        {statsAge && <p className="faint" style={{ margin: "8px 0 0", fontSize: 13 }}>
          Competition stats last read {ago(statsAge)}. They change within hours, so press Compare competition again before you bid.
        </p>}
        <p className={invalidRange ? "err" : "faint"} style={{ margin: "10px 0 0", fontSize: 13 }}>
          {invalidRange ? "The end date must be on or after the start date." : timeField === "posted"
            ? !fromDate && !toDate
              ? "Showing all saved jobs. Find jobs uses its default last 7 days; choose a range to search another posting window."
              : "Filters saved jobs and new Find jobs searches by posting date. Jobs with unknown posting dates are excluded. Dates include both selected days in your local timezone."
            : "Filters saved jobs by when Radar found them. New searches use the default posting window."}
        </p>
      </div>

      <div className="tabs" role="tablist" style={{ marginBottom: 14, flexWrap: "wrap", width: "fit-content", maxWidth: "100%" }}>
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>{t.label} · {counts[t.id]}</button>
        ))}
      </div>

      {list.length === 0 ? (
        <div className="card empty">{jobs.length ? "No jobs match this tab and date range. Try another range or clear the dates." : "No jobs yet. Press Find jobs."}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {list.map((j) => {
            const isOpen = open === j.id;
            const drafting = pending.some((p) => p.kind === "draft_job" && p.payload.mode !== "chat" && p.payload.job_id === j.id);
            const applying = pending.some((p) => p.kind === "proposal_prepare" && p.payload.job_id === j.id);
            const d = j.detail;
            return (
              <div key={j.id} className="card">
                <button className="row-flex job-row" style={{ width: "100%", padding: "14px 18px", textAlign: "left", gap: 12, alignItems: "flex-start" }}
                  onClick={() => setOpen(isOpen ? null : j.id)} aria-expanded={isOpen}>
                  {j.score != null && <span className="chip pub plain" style={{ minWidth: 42, justifyContent: "center" }} title="Fit score">{j.score}</span>}
                  <span className="job-main" style={{ flex: 1, minWidth: 0 }}>
                    <b style={{ display: "block" }}>{j.title || "(untitled job)"}</b>
                    {j.summary.opportunity && <span className="faint">{j.summary.opportunity.tier.toUpperCase()} · {j.summary.opportunity.score}/100 · {j.summary.opportunity.connects_cost ?? "?"} Connects
                      {j.summary.opportunity.niche_fit && ` · ${j.summary.opportunity.niche_fit} niche`}{j.summary.opportunity.ai_tool && ` · ${j.summary.opportunity.ai_tool}`}{j.summary.opportunity.buying_intent && ` · intent ${j.summary.opportunity.buying_intent}`}</span>}
                    {j.assessment?.scope_risk && <span className="faint" style={{ display: "block", fontSize: 13 }}>Scope {j.assessment.scope_risk.replace("_", " ")}{j.assessment.est_hours ? ` · ~${j.assessment.est_hours} h` : ""}{j.assessment.recommended_package ? ` · ${j.assessment.recommended_package.replace("_", " ")}` : ""}</span>}
                    {!!j.summary.opportunity?.diamond_gaps?.length && <span className="faint" style={{ display: "block", fontSize: 12 }}>Not DIAMOND: {j.summary.opportunity.diamond_gaps.join(", ")}</span>}
                    <span className="faint" style={{ fontSize: 13 }}>
                      {[j.summary.budget, j.summary.job_type, j.summary.experience_level, j.summary.proposals_tier, j.summary.client_country].filter(Boolean).join(" · ")}
                    </span>
                    {j.reason && <span style={{ display: "block", fontSize: 13, marginTop: 4 }}>{j.reason}</span>}
                  </span>
                  <span className="row-flex job-chips" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                    {j.summary.opportunity?.over_cap && !j.draft && <span className="chip label plain" title="DIAMOND over the base Connects cap: drafted only when you press Draft">OVER CAP</span>}
                    {isGold(j) && <GoldBadge />}
                    {tierOf(j) && <TierBadge tier={tierOf(j)!} />}
                    {j.summary.manual_selected && <span className="chip label plain">Manually selected</span>}
                    {j.stats?.competition_rank != null && <span className="chip pending plain"
                      title={`${j.stats.competition_why ?? ""} · read ${ago(j.stats_at)}`}>
                      #{j.stats.competition_rank} of {j.stats.compared_with}{j.stats.proposals != null ? ` · ${j.stats.proposals} proposals` : ""}
                    </span>}
                    {j.assessment?.win_chance != null && <span className="chip pending plain" title="Estimated chance of winning">Win {j.assessment.win_chance}%</span>}
                    {(j.draft?.bid ?? j.suggested_bid) && <span className="chip label plain">Bid {bidText((j.draft?.bid ?? j.suggested_bid)!)}</span>}
                    {j.draft && <span className="chip pub plain">View draft · {j.draft.answers?.length ?? 0} screening answers</span>}
                    {tab === "all" && <span className={`chip ${STAGE_CHIP[j.stage]} plain`}>{JOB_STAGE_LABEL[j.stage]}</span>}
                    <span className="faint" style={{ fontSize: 12 }}>{j.summary.published_date && <span title={j.summary.published_date}>Posted {ago(j.summary.published_date)} · </span>}Found {ago(j.found_at)}</span>
                  </span>
                </button>

                {isOpen && (
                  <div className="card-pad" style={{ borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 14 }}>
                    <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
                      <button className="btn sm" onClick={() => setChatJob(j)}>Discuss job</button>
                      {j.url && <a className="btn sm" href={j.url} target="_blank" rel="noreferrer">Open on Upwork ↗</a>}
                      {j.draft?.resume && <a className="btn sm" href={`/resume?job=${j.id}`}>Tailored resume</a>}
                      {j.stage !== "bid" && <button className="btn sm primary" disabled={busy} onClick={() => mark(j.id, "bid", "Marked as bid")}>I bid on this</button>}
                      {j.stage !== "skipped" && <button className="btn sm ghost" disabled={busy} onClick={() => mark(j.id, "skipped", "Skipped")}>Skip</button>}
                      {(j.stage === "skipped" || j.stage === "bid") && <button className="btn sm ghost" disabled={busy} onClick={() => mark(j.id, "shortlisted", "Back on the shortlist")}>Back to shortlist</button>}
                      {j.draft && j.stage !== "bid" && (
                        <button className="btn sm primary" disabled={busy || applying || !online}
                          title="Stages this cover letter as a proposal. Nothing is submitted until you preview and Confirm in Upwork inbox → Proposals."
                          onClick={() => apply(j.id)}>
                          {applying ? "Preparing…" : "Apply on Upwork"}
                        </button>
                      )}
                      {<button className="btn sm ghost" disabled={busy || drafting || !online} aria-expanded={draftEditor === j.id} aria-controls={`draft-instructions-${j.id}`} onClick={() => setDraftEditor(draftEditor === j.id ? null : j.id)}>
                        {drafting ? "Writing…" : j.draft ? "Rewrite draft" : j.summary.opportunity?.over_cap ? `Draft anyway · ${j.summary.opportunity.connects_cost ?? "?"} Connects to apply` : "Draft this anyway"}
                      </button>}
                    </div>

                    {j.stage === "bid" && <form className="card card-pad" onSubmit={(e) => {
                      e.preventDefault();
                      const values = new FormData(e.currentTarget);
                      start(async () => {
                        const result = await saveJobOutcome(j.id, values);
                        if (result.ok) { toast("Outcome saved"); router.refresh(); } else toast(result.error);
                      });
                    }}>
                      <b>Proposal outcome</b>
                      <label className="field"><span>Actual submission date (IST)</span><input className="input" name="submitted_on" type="date" defaultValue={j.summary.outcome?.submitted_on ?? ""}/></label>
                      <label className="field"><span>Actual submitted opening (first two lines)</span><textarea className="input" name="opener" rows={2} maxLength={450} defaultValue={j.summary.outcome?.opener ?? ""} placeholder={j.draft?.cover_letter?.slice(0, 220) ?? "Paste the opening actually sent"}/></label>
                      <label className="field"><span>Opening style</span><select className="input" name="opener_style" defaultValue={j.summary.outcome?.opener_style ?? "unknown"}>
                        <option value="unknown">Unknown</option><option value="technical_insight">Technical insight</option><option value="project_proof">Project proof</option><option value="result">Result or outcome</option><option value="question">Question</option><option value="other">Other</option>
                      </select></label>
                      <label className="field"><span>Outcome</span><select className="input" name="outcome" defaultValue={j.summary.outcome?.status ?? "unknown"}>
                        {["unknown", "unviewed", "viewed", "replied", "interview", "hired"].map((status) => <option key={status} value={status}>{status}</option>)}
                      </select></label>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                        <label className="field"><span>Base Connects spent</span><input className="input" name="base" type="number" min="0" step="1" defaultValue={j.summary.outcome?.base ?? ""}/></label>
                        <label className="field"><span>Boost Connects spent</span><input className="input" name="boost" type="number" min="0" step="1" defaultValue={j.summary.outcome?.boost ?? ""}/></label>
                        <label className="field"><span>Age at submission (minutes)</span><input className="input" name="age" type="number" min="0" defaultValue={j.summary.outcome?.age ?? ""}/></label>
                        <label className="field"><span>Proposals at submission</span><input className="input" name="proposals" defaultValue={j.summary.outcome?.proposals ?? ""}/></label>
                        <label className="field"><span>Contract value (USD)</span><input className="input" name="contractValue" type="number" min="0" step="0.01" defaultValue={j.summary.outcome?.contractValue ?? ""}/></label>
                      </div>
                      <button className="btn sm primary" disabled={busy}>Save outcome</button>
                    </form>}

                    {draftEditor === j.id && (
                      <div id={`draft-instructions-${j.id}`} className="card card-pad">
                        <label className="field">
                          <span>{j.draft ? "What should the AI change?" : "What should the AI include?"} (optional)</span>
                          <textarea className="input" rows={4} maxLength={4000} value={draftNotes[j.id] ?? ""}
                            placeholder="E.g. mention my payment integration experience, add my availability, keep the opening short, and remove the generic introduction."
                            disabled={busy || drafting}
                            onChange={(e) => setDraftNotes((notes) => ({ ...notes, [j.id]: e.target.value }))} />
                        </label>
                        <p className="faint" style={{ fontSize: 13 }}>Your notes guide the cover letter, screening answers and tailored resume. Save any draft edits first so the AI can use them.</p>
                        <div className="row-flex" style={{ gap: 8 }}>
                          <button className="btn sm primary" disabled={busy || drafting || !online} onClick={() => draft(j.id)}>
                            {drafting ? "Writing…" : j.draft ? "Redraft with my input" : "Generate draft"}
                          </button>
                          <button className="btn sm ghost" disabled={busy || drafting} onClick={() => setDraftEditor(null)}>Cancel</button>
                        </div>
                      </div>
                    )}

                    {j.draft && <DraftView key={JSON.stringify(j.draft)} jobId={j.id} draft={j.draft} />}

                    {j.summary.manual_selected && <p className={j.summary.manual_error ? "err" : "faint"} style={{ margin: 0, fontSize: 13 }}>
                      {j.summary.manual_status}{j.summary.manual_error ? ` · ${j.summary.manual_error}` : ""}
                    </p>}
                    <AssessmentView job={j} />

                    {j.suggested_bid && (
                      <p style={{ margin: 0, fontSize: 14 }}><b>Suggested bid {bidText(j.suggested_bid)}</b> <span className="muted">· {j.suggested_bid.reason}</span></p>
                    )}

                    {d && (
                      <div className="faint" style={{ fontSize: 13 }}>
                        Client: spent {money(d.client_spend_total)} · hire rate {d.client_hire_rate_percent ?? "?"}% · {d.client_jobs_posted ?? "?"} jobs posted
                        · rating {d.client_feedback_score ?? "?"} · Connects {d.connects_cost ?? "?"}
                        {d.bid_stats ? ` · others bid: ${d.bid_stats}` : ""}
                      </div>
                    )}

                    {(d?.description || j.summary.description_snippet) && (
                      <details>
                        <summary className="faint" style={{ cursor: "pointer", fontSize: 13 }}>Job description</summary>
                        <p className="muted" style={{ whiteSpace: "pre-wrap", fontSize: 14, marginTop: 6 }}>
                          {(d?.description || j.summary.description_snippet || "").replace(/<\/?untrusted_participant_content>/g, "").trim()}
                        </p>
                      </details>
                    )}

                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {chatJob && <JobChat key={chatJob.id} job={chatJob} online={online} onClose={() => setChatJob(null)} />}
    </>
  );
}

// Why the job was found and the Filter & rank agent's verdict: fit for your skills, applicants, win chance, why.
function AssessmentView({ job }: { job: JobRow }) {
  const a = job.assessment;
  if (!a && !job.summary.found_by) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 14 }}>
      {job.summary.found_by && <span className="faint" style={{ fontSize: 13 }}>Found by: {job.summary.found_by}</span>}
      {a && (
        <>
          <div className="row-flex" style={{ gap: 6, flexWrap: "wrap" }}>
            <span className="chip pub plain">Fit {a.fit_score}/100</span>
            {a.win_chance != null && <span className="chip pending plain">Win chance {a.win_chance}%</span>}
            {a.competition && <span className="chip plain">Applicants: {a.competition}</span>}
            {a.stage === "pre" && <span className="chip hidden plain">First pass only</span>}
            {isGold(job) && <GoldBadge />}
            {tierOf(job) && <TierBadge tier={tierOf(job)!} />}
            {a.est_hours != null && a.est_hours > 0 && <span className="chip plain">About {Math.round(a.est_hours * 10) / 10} h of work</span>}
          </div>
          {a.brief && <span><b>What it is:</b> {a.brief}</span>}
          <span><b>{job.stage === "shortlisted" || job.stage === "bid" ? "Why kept" : "Why not"}:</b> {a.why}</span>
          {a.matched_skills?.length > 0 && <span className="muted" style={{ fontSize: 13 }}>Matches your skills: {a.matched_skills.join(", ")}</span>}
          {a.missing_skills?.length > 0 && <span className="muted" style={{ fontSize: 13 }}>Not in your profile: {a.missing_skills.join(", ")}</span>}
        </>
      )}
    </div>
  );
}

const toLines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

// The draft, read-only until you press Edit; Save keeps your version (Rewrite draft replaces it with a new one).
function DraftView({ jobId, draft }: { jobId: string; draft: JobDraft }) {
  const toast = useToast();
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [letter, setLetter] = useState(draft.cover_letter);
  const [highlights, setHighlights] = useState((draft.resume_highlights ?? []).join("\n"));
  const [questions, setQuestions] = useState((draft.questions ?? []).join("\n"));
  const [saving, start] = useTransition();
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { toast("Copy failed: select the text instead"); }
  };
  const save = () => start(async () => {
    const r = await saveDraft(jobId, { cover_letter: letter, resume_highlights: toLines(highlights), questions: toLines(questions) });
    if (r.ok) { toast("Draft saved"); setEditing(false); router.refresh(); } else toast(r.error);
  });

  if (editing) return (
    <fieldset className="fieldset">
      <legend>Edit draft</legend>
      <div className="field full">
        <label htmlFor={`cl-${jobId}`}>Cover letter <span className="faint">· {letter.length} chars</span></label>
        <textarea id={`cl-${jobId}`} rows={12} value={letter} onChange={(e) => setLetter(e.target.value)} />
      </div>
      <div className="field full">
        <label htmlFor={`hl-${jobId}`}>Resume highlights (one per line)</label>
        <textarea id={`hl-${jobId}`} rows={5} value={highlights} onChange={(e) => setHighlights(e.target.value)} />
      </div>
      <div className="field full">
        <label htmlFor={`q-${jobId}`}>Questions to ask (one per line)</label>
        <textarea id={`q-${jobId}`} rows={3} value={questions} onChange={(e) => setQuestions(e.target.value)} />
      </div>
      <div className="row-flex" style={{ gap: 8 }}>
        <button className="btn sm primary" disabled={saving} onClick={save}><Icon name="check" /> {saving ? "Saving…" : "Save"}</button>
        <button className="btn sm ghost" disabled={saving} onClick={() => {
          setEditing(false); setLetter(draft.cover_letter);
          setHighlights((draft.resume_highlights ?? []).join("\n")); setQuestions((draft.questions ?? []).join("\n"));
        }}>Cancel</button>
      </div>
    </fieldset>
  );

  return (
    <fieldset className="fieldset">
      <legend>{draft.before_sending?.length ? "Application draft · do this before sending" : "Application draft · ready to copy"}</legend>
      {draft.before_sending && draft.before_sending.length > 0 && (
        <div role="alert" style={{ border: "1px solid var(--warn, #d97706)", borderRadius: 8, padding: "8px 12px", fontSize: 14 }}>
          <b>Before you send</b>
          <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>{draft.before_sending.map((t, i) => <li key={i}>{t}</li>)}</ul>
        </div>
      )}
      <div className="row-flex" style={{ gap: 6 }}>
        <b style={{ fontSize: 14 }}>Cover letter</b>
        <button className="btn sm ghost" style={{ marginLeft: "auto" }} onClick={() => setEditing(true)}>Edit</button>
        <button className="btn sm ghost" onClick={() => copy(draft.cover_letter)}>Copy cover letter</button>
      </div>
      <p style={{ whiteSpace: "pre-wrap", fontSize: 14, margin: 0 }}>{draft.cover_letter}</p>
      {draft.bid && draft.bid.amount > 0 && (
        <p style={{ margin: 0, fontSize: 14 }}><b>Bid ${draft.bid.amount}{draft.bid.unit === "hour" ? "/hr" : " fixed"}</b> <span className="muted">· {draft.bid.reason}</span></p>
      )}
      {draft.answers && draft.answers.length > 0 && (
        <>
          <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
            <b style={{ fontSize: 14 }}>Screening answers · {draft.answers.length}</b>
            <button className="btn sm ghost" onClick={() => copy(draft.answers!.map((a, i) => `${i + 1}. ${a.question}\n\n${a.answer}`).join("\n\n"))}>Copy all answers</button>
          </div>
          <p className="faint" style={{ margin: 0 }}>Paste each answer into the matching question on Upwork.</p>
          {draft.answers.map((a, i) => (
            <div key={i} style={{ fontSize: 14 }}>
              <div className="row-flex" style={{ gap: 8, alignItems: "flex-start" }}>
                <b style={{ flex: 1 }}>{i + 1}. {a.question}</b>
                <button className="btn sm ghost" aria-label={`Copy answer ${i + 1}`} onClick={() => copy(a.answer)}>Copy answer</button>
              </div>
              <div style={{ whiteSpace: "pre-wrap", userSelect: "text", marginTop: 6 }}>{a.answer}</div>
            </div>
          ))}
        </>
      )}
      {draft.portfolio_picks && draft.portfolio_picks.length > 0 && (
        <>
          <b style={{ fontSize: 14 }}>Attach these portfolio projects</b>
          <ol style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>{draft.portfolio_picks.slice(0, 4).map((p, i) => <li key={i}><b>{p.name}</b> — {p.why}</li>)}</ol>
        </>
      )}
      {draft.resume_highlights?.length > 0 && (
        <>
          <b style={{ fontSize: 14 }}>Resume highlights for this job</b>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>{draft.resume_highlights.map((h, i) => <li key={i}>{h}</li>)}</ul>
        </>
      )}
      {draft.questions && draft.questions.length > 0 && (
        <>
          <b style={{ fontSize: 14 }}>Questions to ask</b>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>{draft.questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
        </>
      )}
    </fieldset>
  );
}
