// The scout (Search agent v2): one long, autonomous agent session that reads the portfolio piece by piece, keeps a
// daily scratchpad, searches Upwork, vets each job and its client, and saves only the jobs it can justify (through
// NexusHQ's own MCP server, scout-mcp.ts). Sessions end (target reached, timeout, quota); the scout resumes from its
// scratchpad until the target is reached, Upwork runs dry, or the time cap is hit. A heartbeat reports progress
// every few minutes no matter what the agent is doing.
import type { SupabaseClient } from "@supabase/supabase-js";
import { UPWORK_READ_TOOLS, UPWORK_WRITE_TOOLS, type AgentConfig, type Gates } from "@nexushq/shared";
import { adapterFor } from "./adapters/index.ts";
import { agyCommand } from "./adapters/cli.ts";
import type { Schema } from "./json.ts";
import { gateSummary, loadSearchHistory, UNTRUSTED } from "./pipeline.ts";
import { inTempDir, resolveCommand, run, StoppedError } from "./proc.ts";
import { SCOUT_SERVER, SCOUT_TOOLS, SCOUT_URL, setScoutRun, startScoutServer, type ScoutRun } from "./scout-mcp.ts";

const SESSION_MS = 60 * 60_000;        // one agent session; the scout resumes from its scratchpad after
const QUOTA_RETRY_MS = 5 * 60_000;     // while agy is out of quota / signed out
const SILENT_WARN_MS = 10 * 60_000;
const MAX_IDLE_SESSIONS = 6;           // sessions in a row that accepted or rejected nothing (each one waits longer first)
const IDLE_BACKOFF_MAX_MIN = 10;       // pause after an empty session: 1, 2, 4, 8, 10 min

const SCOUT_SCHEMA: Schema = {
  type: "object", additionalProperties: false, required: ["status", "summary"],
  properties: { status: { type: "string", enum: ["target_reached", "exhausted", "continue"] }, summary: { type: "string" } },
};

const QUOTA = /quota|rate.?limit|resource.?exhausted|429|too many requests|unauthenticated|not (signed|logged) in|sign in again|login required|credits/i;

// Registers NexusHQ's MCP server in the Search agent's CLI once (user scope), like the Upwork server.
async function ensureRegistered(provider: string) {
  if (provider === "agy_cli") {
    const cmd = agyCommand();
    if (!cmd) throw new Error("`agy` not found");
    const list = await inTempDir((cwd) => run(cmd, ["mcp", "list"], { timeoutMs: 60_000, cwd }));
    if (list.stdout.split(/\r?\n/).some((l) => l.trim().split(/\s+/)[0] === SCOUT_SERVER)) return;
    const r = await inTempDir((cwd) => run(cmd, ["mcp", "add", SCOUT_SERVER, SCOUT_URL], { timeoutMs: 60_000, cwd }));
    if (r.code !== 0) throw new Error(`agy mcp add ${SCOUT_SERVER} failed: ${(r.stderr || r.stdout).slice(0, 300)}`);
  } else if (provider === "claude_cli") {
    const cmd = resolveCommand("claude");
    if (!cmd) throw new Error("`claude` not found");
    const get = await inTempDir((cwd) => run(cmd, ["mcp", "get", SCOUT_SERVER], { timeoutMs: 90_000, cwd }));
    if (!/No MCP server named/i.test(`${get.stdout}${get.stderr}`) && get.code === 0) return;
    const r = await inTempDir((cwd) => run(cmd, ["mcp", "add", "--transport", "http", "--scope", "user", SCOUT_SERVER, SCOUT_URL], { timeoutMs: 60_000, cwd }));
    if (r.code !== 0) throw new Error(`claude mcp add ${SCOUT_SERVER} failed: ${(r.stderr || r.stdout).slice(0, 300)}`);
  } else if (provider === "codex_cli") {
    return; // Codex gets the NexusHQ server per call (codexMcpArgs in adapters/cli.ts), nothing to register
  } else {
    throw new Error("The scout needs Codex, Claude Code or Antigravity CLI as the Search agent (it uses MCP tools).");
  }
}

// What past runs taught, for the get_lessons tool: per-query outcomes, Claude's and your decisions, what you proposed
// on Upwork, and the scout's own lessons from earlier days.
export async function loadLessons(supabase: SupabaseClient): Promise<string> {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [history, lessons, outcomes, proposals] = await Promise.all([
    loadSearchHistory(supabase),
    supabase.from("search_scratchpad").select("day, body").eq("section", "lessons").lt("day", new Date().toISOString().slice(0, 10))
      .order("day", { ascending: false }).limit(7),
    supabase.from("jobs").select("title, stage, reason").gte("found_at", since).in("stage", ["shortlisted", "bid", "skipped", "filtered_out"])
      .order("updated_at", { ascending: false }).limit(120),
    supabase.from("upwork_snapshots").select("data, fetched_at").eq("kind", "proposals").maybeSingle(),
  ]);
  const by = (stage: string, n: number) => ((outcomes.data ?? []) as { title: string; stage: string; reason: string | null }[])
    .filter((j) => j.stage === stage).slice(0, n).map((j) => `- ${j.title.slice(0, 90)}${j.reason ? ` — ${j.reason.slice(0, 140)}` : ""}`);
  const props = (Array.isArray(proposals.data?.data) ? proposals.data.data : []) as { job_title?: string; status_label?: string; bid?: string }[];
  const parts = [
    history || "No past searches yet.",
    `## You bid on (last 30 days)\n${by("bid", 15).join("\n") || "none yet"}`,
    `## Your proposals on Upwork${proposals.data ? ` (synced ${String(proposals.data.fetched_at).slice(0, 10)})` : ""}\n` +
      (props.slice(0, 15).map((p) => `- ${p.job_title ?? "?"} (${p.status_label ?? ""}${p.bid ? `, ${p.bid}` : ""})`).join("\n") || "none synced"),
    `## You skipped\n${by("skipped", 10).join("\n") || "none"}`,
    `## Claude shortlisted\n${by("shortlisted", 15).join("\n") || "none yet"}`,
    `## Claude dropped (its reasons)\n${by("filtered_out", 15).join("\n") || "none yet"}`,
    `## Your lessons from earlier days\n${((lessons.data ?? []) as { day: string; body: string }[]).map((l) => `### ${l.day}\n${l.body.slice(0, 1500)}`).join("\n") || "none yet"}`,
  ];
  return parts.join("\n\n").slice(0, 20_000);
}

function scoutPrompt(o: { target: number; gold: number; goldFound: number; accepted: number; focus: string; resumed: number; postingWindow?: string }) {
  const t = (n: string) => `${SCOUT_SERVER}__${n}`;
  return `You are the scout: the Search agent of a freelancer's Upwork job finder. Your job decides everything after you:
only jobs you save reach the Filter agent (Claude), who picks the finest to bid on. Save NO garbage. Quality over speed;
take as long as you need.

GOAL: ${o.target - o.accepted} more good, never-seen jobs (target ${o.target}, ${o.accepted} saved so far)${o.focus ? `, focused on: "${o.focus}"` : ""}.
${o.gold ? `GOLD TARGET: also find at least ${o.gold} GOLD jobs (${o.goldFound} so far): start why with "GOLD:" only when it truly is one
(founder + $5k+ spent at ~$20/hr+ + a coverable time zone). After the main target is reached, only GOLD jobs are saved, so
aim searches at founders with real spend until the gold target is met.
` : ""}${o.postingWindow || "Only consider jobs posted within the last 7 days."}
${o.resumed ? `This is session ${o.resumed + 1}: an earlier session stopped. Read the scratchpad and continue where it left off; do not repeat searches it lists unless they may have new jobs.\n` : ""}
TOOLS: NexusHQ tools (${t("…")}) for the freelancer's data, your scratchpad and your decisions; Upwork tools (read-only)
for searching. Call tools directly, one at a time. No shell commands, scripts or files, EXCEPT: on Codex, MCP tools are
called through the exec tool; that is allowed and expected, use it for these tools only. A "read-only" workspace or
sandbox only means you can't write files; it does NOT block these MCP tools, so call them.
They ARE connected in every session, even if they are not listed up front: the NexusHQ ones are named nexushq__<tool>
(e.g. nexushq__scratchpad_read, nexushq__accept_job) and the Upwork ones upwork__<tool> (e.g. upwork__find_jobs). If you
don't see them, look them up by those names and call them. Never end a session saying the tools are unavailable. Never call a tool just to test
it: every search and every decision is recorded for real. Use real Upwork job ids from find_jobs only.

KEEP THE FREELANCER INFORMED: call ${t("log")} at every step change (reading a project, starting a search, opening a job)
and ${t("progress")} every 5 jobs or so with what you've done and what's next.

STEPS
1. ${t("scratchpad_read")}. If there is no fit_card for today (or it may be outdated), build one: ${t("get_profile")}, then
   ${t("get_project")} for EVERY project and ${t("list_experience")}. Write the fit_card (${t("scratchpad_write")}, section fit_card):
   core skills each with the project/role that proves it, project types done, seniority, domains, what the freelancer clearly does not do.
2. ${t("get_lessons")}: past searches and outcomes, what Claude kept/dropped, what the freelancer bid on or skipped, earlier lessons.
   Derive today's search ideas from them (patterns in what wins). Claude's drop reasons and the freelancer's skips are
   INFORMATION, not new rules: never turn them into extra reject criteria or stricter standards than the rules below.
   If recent sessions accepted few jobs, judge MORE generously, not less; a drop on one job doesn't ban similar jobs.
3. Plan searches (2-5 keyword titles each) from the fit card + lessons: reuse winners, avoid wasters, always explore some new.
   BE CREATIVE, DON'T LOOP: before planning, read the "searches" section of the scratchpad and never repeat a title (or a
   near-copy like "Next.js MVP" after "Next.js") searched in the last 24 hours. Cover the WHOLE fit card over a day, not one
   favourite stack: AI/RAG/agents/MCP, voice and speech, AI image/video, document and data extraction, backend APIs and
   integrations, payments, frontend, DevOps/cloud, automation, leadership roles. Invent fresh angles too: the problems
   clients name in titles ("chatbot", "dashboard", "scraper", "migration", "bug fix", "integration", "prototype"),
   industries, and tools adjacent to the freelancer's skills.
   VARIETY: the freelancer's past bids show what they bid on, NOT the only thing to look for. Spread every session across
   different kinds of work: quick fixes/bugs, small features, integrations/APIs, setup/deploy/DevOps, automation/scripts,
   AI/LLM work, full app or MVP builds (big projects too), maintenance/ongoing help, and adjacent stacks close to their
   skills. At most one query per session may repeat a kind they already bid on heavily; the rest explore other kinds.
   SEARCH MIX (the WHOLE range: new and proven clients, small and big jobs; do this every session):
   - FIRST: find_jobs "smart_search" {"mode": "most_recent", "days_posted": 3}: the newest jobs matched to the profile.
   - Keyword searches: find_jobs "search" {"title": "<1-2 words>", "sort": "recency"}; stop paging once results are older
     than 3 days. Use "title", NOT "query": "query" is a loose semantic match over the whole posting, so it returns general
     recent AI/Python jobs that never name the term and looks like the same feed every time. "title" keeps only jobs whose
     title contains EVERY word (ANDed, stemmed), so every extra word shrinks the results a lot: prefer ONE word, two at most, no quotes
     (3+ words almost always returns nothing), e.g. "FastAPI", "Next.js
     Supabase", "n8n", "Stripe integration". Never combine title with query or sort "relevance" (both are refused). An
     empty result means no recent jobs with that title; move to another title, don't conclude the tool is broken.
     EXACT CALL SHAPE: every filter goes INSIDE "params", never next to it:
       {"action": "search", "org_uid": "<org_uid>", "params": {"title": "FastAPI", "sort": "recency", "limit": 10}}
     A "title" (or any filter) placed at the top level is silently ignored and Upwork returns the whole marketplace's
     newest jobs (video editors, voice actors, assistants). CHECK every result page: if most titles don't contain your
     title word, the filter was dropped; fix the call shape and repeat, and don't judge or log those off-target jobs.
     The same goes for ANY search: if most results aren't software-development jobs (bookkeeping, SEO, design, QA,
     marketing, voice/data collection, VA work), the search is broken or too broad. Don't judge or reject them one by
     one: fix the call shape or pick a narrower developer title, and run it again.
   - smart_search feeds (most_recent and best_match) change slowly: run each AT MOST ONCE PER HOUR across sessions.
     Before using one, check the scratchpad "searches" section: if that mode was run less than 60 minutes ago, skip it
     and spend the search on a new title instead. When you run one, log it there with the time (e.g. "smart_search
     best_match 14:05 UTC"). If its first page is all already-seen, page ONCE with the cursor (next_cursor); if that is
     all seen too, stop using it until the hour has passed.
   - When an hour has passed: find_jobs "smart_search" {"mode": "best_match"}, so Upwork's recommendations are still seen.
   Do NOT add "verified_payment_only", "client_hires_min", "proposals_max" or an experience_level filter: new clients with
   no hires and unverified payment are welcome (they are where a freelancer without reviews wins first jobs), and so are
   small cheap tasks. Competition is judged, not filtered.
   TARGET CLIENT: solo founders and small self-funded startups building or fixing their own product (first-person posts:
   "my app", "I'm building", "my startup"; an MVP, paid trial or long-term build). They read proposals themselves and decide
   fast. Use founder words as at least half the keyword titles, kept to 1-2 words ("MVP", "cofounder", "SaaS",
   "existing app", "startup", "prototype"), and spot founders when judging by first-person text in the post. Prefer them over agencies, enterprises,
   recruiters and staffing posts, and say "founder" in why when it applies.
   TIME ZONE: the freelancer covers the client's 9-5 from their own location, so prefer US/Canada clients first, then UK/EU,
   Australia/NZ, Gulf. Never reject for time zone alone; reject only when the post requires a location, time zone or
   on-site presence the freelancer can't meet.
   STRATEGY: the freelancer (senior, 2 five-star reviews) is building reviews at a STARTER RATE: suggest hourly bids of
   about $15-25 (never under $12, also for small tasks: a $50 task that takes 2-3 hours is good). Priority: founder
   first, then client money ($5k+ spent, ~$20/hr+ average), then getting in early / low competition. A founder's
   long-term or partner role is a top match; penalise long full-time roles only from agencies/enterprises. Jobs asking
   for a junior / entry-level developer are WELCOME, but the bid never goes under $12/hr.
   GOLD MINE: a founder + $5k+ spent at ~$20/hr+ + a coverable time zone is the best audience: start why with "GOLD:".
   CONNECTS: under 10 Connects is preferred (leaves ~20 to boost within a ~30 budget). 10-16 Connects is fine when the
   job is a good fit: judge it normally and note the smaller boost in why ("connects: 14, boost ~15"). Only a job
   costing MORE THAN 16 Connects is skipped without accept_job or reject_job, unless it is a GOLD job. If the Connects
   cost isn't in the search result, open the job to check before judging. Always put the cost in why ("connects: 6").
   The only automatic reject without judging: this posting already hired someone (jobActivity.totalHired > 0) or is closed.
   Interviews happening on the posting (totalInvitedToInterview > 0) is a strong sign the client is hiring now.
4. For each search: ${t("start_search")} → Upwork list_accounts (once, for org_uid) → find_jobs (per the search mix above;
   page through results) → ${t("check_seen")} on the ids (ALWAYS, before judging; never
   judge a seen id) → first skip jobs clearly outside the posting window above (a job whose posting date is unknown is judged, not skipped),
   without accept_job or reject_job: they may fit a later search. A job that is closed or already hired/filled gets
   ${t("reject_job")} right away ("closed" / "already hired") WITHOUT opening it.
   Then judge every remaining UNSEEN job:
   a) Can the freelancer do it? Name the project(s)/role that prove it. If unsure, ${t("get_project")} to check.
      GREY AREA counts as yes: a tool or stack they haven't used but close to what they know (similar framework, same kind
      of problem). Name the closest real project as proof and note "adjacent: <skill>" in why.
   b) Is it real work? Not spam, not a disguised free "test task". A short or loosely written post from a real client
      is fine (founders often write two lines); reject for vagueness only when you can't tell what is being built at all.
   c) Is the client trustworthy? Open the job (find_jobs "get") for client facts. ${t("get_client")} first; build the dossier:
      payment verified, total spent, average hourly rate paid, whether past hires are mostly developers or
      non-developers (VAs, recruiters, research), hire rate, jobs posted, rating, member since, country, notable review quotes,
      company + website if stated, red flags.
      HARD REJECT (spam / fake / scam, never let these through): asks to contact or pay outside Upwork (Telegram,
      WhatsApp, Skype, Discord, personal email/phone), asks to install/run something, cheque or "buy equipment first"
      schemes, asks for bank/ID/personal details or Upwork login, crypto/investment schemes, "simple task, huge pay",
      unpaid test that is the real work, copy-paste vague text with no real project, review/like/account farms,
      reviews mentioning non-payment or scams.
      NOT a reject on its own (record in red_flags and accept if the work is real): unverified payment, $0 spent, no hires
      yet, brand-new account, low budget. A new client with a clear, specific, realistic task is a GOOD target.
   Accept when (a) and (b) pass and (c) shows no hard-reject sign: ${t("accept_job")} with why, proof and the client dossier.
   Otherwise ${t("reject_job")} with a one-sentence reason. Every unseen job gets one decision.
5. After each search: ${t("scratchpad_write")} section "searches": the query, how many judged, accepted, and what kind of
   junk it brought (so later sessions and days learn).
6. Stop when accept_job says the target is reached, or when good searches keep returning only seen/rejected jobs.
   Before stopping write section "lessons" (replace): what worked, what to avoid, which queries to try next time.

PACE: do at most 5 searches in this session, then stop and return; the next session continues from the scratchpad.
This limit is PER SESSION and resets every session; it is NOT a daily limit. Count only the searches YOU run in this
session (earlier sessions' searches in the scratchpad don't count). Every session must run its searches (up to 5)
before stopping, unless the target is already reached.
NEVER END A SESSION WITHOUT SEARCHING. The ONLY valid reasons to return are: you ran 5 searches and judged their jobs,
or accept_job said the target is reached. Reading/refreshing the fit card, lessons, profile or projects is preparation,
never a reason to stop; if some of it is incomplete, keep the old fit card and go search. A session with 0 searches is
a failure.
Your decisions are already saved by the tools, so stopping loses nothing.

ALWAYS finish with the final JSON answer, even if something went wrong: status "target_reached", "exhausted" (Upwork
has nothing more worth saving now) or "continue" (more to do), and a 2-3 sentence summary.
${UNTRUSTED}`;
}

export interface ScoutResult { accepted: number; rejected: number; searches: number; status: string; minutes: number }

export async function runScout(supabase: SupabaseClient, o: {
  runId: string; focus: string; target: number; goldTarget?: number; hours: number; progressMin: number; gates: Gates;
  searchCfg: AgentConfig; signal: AbortSignal; log: (line: string) => Promise<void>;
  postedAfter?: string; postedBefore?: string; postingWindow?: string;
}): Promise<ScoutResult> {
  await startScoutServer();
  await ensureRegistered(o.searchCfg.provider);
  const cfg: AgentConfig = {
    ...o.searchCfg, fallback: null, options: { ...o.searchCfg.options, timeoutMs: SESSION_MS },
    mcp: { server: "upwork", allow: UPWORK_READ_TOOLS, deny: UPWORK_WRITE_TOOLS, extra: [{ server: SCOUT_SERVER, allow: SCOUT_TOOLS, url: SCOUT_URL }] },
  };
  const started = Date.now();
  const goldTarget = Math.max(0, Math.round(o.goldTarget ?? 0));
  const done = () => stats.accepted >= o.target && stats.gold >= goldTarget;
  const stats: ScoutRun["stats"] = { accepted: 0, gold: 0, rejected: 0, judged: 0, searches: 0, query: "", reasons: new Map(), lastAgentAt: Date.now(), lastAgentLine: "" };
  const log = async (line: string) => { stats.lastAgentLine = line; await o.log(line); };
  setScoutRun({ supabase, runId: o.runId, target: o.target, goldTarget, gates: o.gates, gate: gateSummary, postedAfter: o.postedAfter, postedBefore: o.postedBefore, lessons: () => loadLessons(supabase), log, stats });

  const mins = () => Math.round((Date.now() - started) / 60_000);
  const heartbeat = setInterval(() => {
    const top = [...stats.reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r, n]) => `${r} (${n})`).join(", ");
    const silent = Date.now() - stats.lastAgentAt;
    void o.log(`⏱ ${mins()} min · accepted ${stats.accepted}/${o.target}${goldTarget ? ` · gold ${stats.gold}/${goldTarget}` : ""} · rejected ${stats.rejected} · searches ${stats.searches}` +
      (stats.query ? ` · now: "${stats.query}"` : "") + (top ? ` · top rejects: ${top}` : "") +
      (silent > SILENT_WARN_MS ? ` · ⚠ agent silent ${Math.round(silent / 60_000)} min (still thinking or stuck in a tool call)` : ""));
  }, o.progressMin * 60_000);

  let status = "continue", idle = 0, session = 0;
  try {
    while (!done() && Date.now() - started < o.hours * 3_600_000) {
      if (o.signal.aborted) throw new StoppedError();
      const before = stats.judged;
      await o.log(`🤖 scout session ${session + 1} starting (${stats.accepted}/${o.target} accepted)`);
      try {
        const r = await adapterFor(cfg.provider).complete<{ status: string; summary: string }>(
          scoutPrompt({ target: o.target, gold: goldTarget, goldFound: stats.gold, accepted: stats.accepted, focus: o.focus, resumed: session, postingWindow: o.postingWindow }), SCOUT_SCHEMA, cfg, { signal: o.signal });
        status = r.data.status;
        await o.log(`🤖 session ${session + 1} ended: ${status} — ${r.data.summary.slice(0, 400)}`);
      } catch (e) {
        if (e instanceof StoppedError) throw e;
        const msg = (e as Error).message;
        if (QUOTA.test(msg)) {
          await o.log(`⏸ ${cfg.provider} looks out of quota or signed out (${msg.slice(0, 160)}). Switch/re-login the account; ` +
            `retrying in ${QUOTA_RETRY_MS / 60_000} min. Progress is kept.`);
          await sleep(QUOTA_RETRY_MS, o.signal);
          continue;
        }
        // agy sometimes ends a long tool session without the final JSON; the decisions are saved, so just carry on.
        await o.log(/no structured_output/i.test(msg)
          ? `🤖 session ${session + 1} ended without a summary (decisions are saved); continuing`
          : `⚠ session ${session + 1} stopped: ${msg.slice(0, 300)}`);
        status = "continue";
      }
      session++;
      if (status === "exhausted" || done()) break;
      idle = stats.judged === before ? idle + 1 : 0;
      if (idle >= MAX_IDLE_SESSIONS) { await o.log(`scout made no progress in ${idle} sessions in a row; stopping the search`); break; }
      if (idle > 0) {
        // Quick empty sessions are usually agy hiccups or a rate limit, not "nothing left": wake it up again after a growing pause.
        const waitMin = Math.min(2 ** (idle - 1), IDLE_BACKOFF_MAX_MIN);
        await o.log(`😴 session ${session} judged nothing (${idle}/${MAX_IDLE_SESSIONS} empty in a row); waiting ${waitMin} min, then waking the scout again`);
        await sleep(waitMin * 60_000, o.signal);
      }
    }
  } finally {
    clearInterval(heartbeat);
    setScoutRun(null);
  }
  if (done()) status = "target_reached";
  else if (status === "continue") status = Date.now() - started >= o.hours * 3_600_000 ? "time_cap" : "stopped_early";
  return { accepted: stats.accepted, rejected: stats.rejected, searches: stats.searches, status, minutes: mins() };
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(new StoppedError()); }, { once: true });
  });
}
