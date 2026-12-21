// The Find jobs pipeline's shared vocabulary: job stages (one inbox tab each), the free code gates applied before
// any AI ranking, and how big the shortlist is. The worker writes jobs; the admin reads them (public.jobs).

import type { TailoredResume } from "./upwork.ts";

export const JOB_STAGES = ["found", "gated_out", "filtered_out", "shortlisted", "bid", "skipped"] as const;
export type JobStage = (typeof JOB_STAGES)[number];
export const isJobStage = (v: unknown): v is JobStage => (JOB_STAGES as readonly unknown[]).includes(v);

export const JOB_STAGE_LABEL: Record<JobStage, string> = {
  found: "Found", gated_out: "Gated out", filtered_out: "Filtered out", shortlisted: "Shortlist", bid: "Bid", skipped: "Skipped",
};

// Fields kept from a search result (find_jobs search / smart_search) and from the job detail (find_jobs get).
/** Tests an ISO timestamp against inclusive start and exclusive end bounds. Unknown dates never match an active filter. */
export function matchesJobTime(value: string | null | undefined, after?: string, before?: string): boolean {
  if (!after && !before) return true;
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) && (!after || time >= Date.parse(after)) && (!before || time < Date.parse(before));
}

export interface JobSummary {
  id: string;
  title: string;
  url: string;
  description_snippet?: string;
  skills?: string[];
  budget?: string;
  job_type?: string;
  experience_level?: string;
  proposals_tier?: string;
  client_country?: string;
  client_verified?: boolean;
  published_date?: string;
  found_by?: string; // why Search picked it up: "Upwork recommended" or the query that found it
  manual_selected?: boolean;
  manual_status?: string;
  manual_error?: string;
  outcome?: { status: string; base: number | null; boost: number | null; contractValue: number | null; age: number | null; proposals: string | null; submitted_on?: string | null; opener?: string | null; opener_style?: string; recorded_at: string };
  opportunity?: { score: number; tier: "diamond" | "gold" | "silver" | "watchlist" | "low"; client_type: string; minutes: number | null; proposals?: string; connects_cost: number | null; boost: number | null; components: { technical_fit: number }; interview_angle: string; question: string; first_milestone: string; engagement?: "flexible" | "unclear" | "incompatible"; engagement_evidence?: string; discovered_at: string;
    niche_fit?: "core" | "adjacent" | "off"; buying_intent?: string; prototype_evidence?: string; ai_tool?: string; intent_signals?: string[];
    product_type?: string; over_cap?: boolean; diamond_gaps?: string[]; boost_note?: string; connects_decision?: string };
}

export function parseUpworkJobLink(value: unknown): { id: string; url: string } | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const link = new URL(value.trim());
    if (link.protocol !== "https:" || !["upwork.com", "www.upwork.com"].includes(link.hostname) || link.username || link.password || link.port) return null;
    const match = link.pathname.match(/(?:^|[/_])(~\d{6,30})\/?$/);
    if (!match || !/^\/(?:jobs\/|freelance-jobs\/apply\/|nx\/search\/jobs\/details\/)/.test(link.pathname)) return null;
    return { id: match[1], url: `https://www.upwork.com/jobs/${match[1]}/` };
  } catch { return null; }
}

// The Filter & rank agent's verdict on one job (public.jobs.assessment).
export interface JobAssessment {
  fit_score: number;        // 0-100: how well the job matches your skills and projects
  win_chance: number;       // 0-100: estimated chance of winning it (fit, competition, client, budget)
  competition: string;      // e.g. "5 to 10 proposals"; what Upwork shows about other applicants
  why: string;              // why it was kept or dropped
  matched_skills: string[]; // your skills this job asks for
  missing_skills: string[]; // what it asks for that your profile doesn't show
  stage: "pre" | "final";   // pre = list data only, final = with job details
  tier?: 1 | 2 | 3 | 4;     // 1 credible+big, 2 credible+small, 3 uncredible(new)+big, 4 uncredible(new)+small
  brief?: string;           // 2-3 sentences: what the client wants and what the work is
  est_hours?: number;       // the Filter agent's estimate of the hours the work takes (for effective $/hr)
  // Niche scope assessment (preliminary until the code is reviewed): drives the package the Writer offers.
  scope_risk?: "small_fix" | "cleanup" | "launch_prep" | "backend_work" | "missing_architecture";
  existing_backend?: "yes" | "partial" | "no" | "unknown";
  missing_components?: string[];
  recommended_package?: "audit" | "launch_ready" | "production_plus" | "custom" | "hourly";
  repeat_potential?: "high" | "medium" | "low";
}

export const TIER_LABELS: Record<1 | 2 | 3 | 4, string> = {
  1: "Tier 1 · credible client, big project",
  2: "Tier 2 · credible client, small project",
  3: "Tier 3 · new client, big project",
  4: "Tier 4 · new client, small project",
};

// Live competition stats the "Compare competition" button reads from Upwork for one job (public.jobs.stats).
// Unknown values are null. The rank fields are relative to the batch that was compared together.
export interface JobStats {
  proposals: number | null;        // exact count (Freelancer Plus); null when Upwork only gave a tier
  proposals_tier: string | null;   // e.g. "20 to 50"
  invites_sent: number | null;
  interviewing: number | null;
  offered: number | null;
  hired: number | null;
  bid_avg: number | null;          // what other applicants bid (unit not specified by Upwork)
  bid_min: number | null;
  bid_max: number | null;
  client_hire_rate: number | null; // %
  client_feedback: number | null;  // 0-5
  client_spend: number | null;     // USD
  closed: boolean;                 // the job is no longer open to proposals
  checked_at: string;
  competition_score?: number;      // 0-100, higher = easier to stand out, relative to the compared batch
  competition_rank?: number;       // 1 = least competition in the batch
  compared_with?: number;          // batch size
  competition_why?: string;
}

const TIER_GUESS: [RegExp, number][] = [
  [/fewer than 5|less than 5/i, 3], [/^5 to 10/i, 7.5], [/10 to 15/i, 12.5], [/15 to 20/i, 17.5], [/20 to 50/i, 35], [/50\+|more than 50/i, 75],
];

// Higher percentile = better. Equal values share their average position, so ties never decide a ranking by order alone.
function percentiles(values: (number | null)[], lowerIsBetter: boolean): (number | null)[] {
  const known = values.filter((v): v is number => v != null);
  if (known.length < 2) return values.map((v) => (v == null ? null : 1));
  return values.map((v) => {
    if (v == null) return null;
    const below = known.filter((k) => (lowerIsBetter ? k > v : k < v)).length;
    const equal = known.filter((k) => k === v).length;
    return (below + (equal - 1) / 2) / (known.length - 1);
  });
}

// Compare competition drops jobs that are a waste of Connects (the Job radar's goal: the best chance the client opens
// your proposal and hires you). Upwork exposes no "client viewed proposals" flag, so "client is active" means at least
// one invite sent or one applicant invited to interview on this posting.
export const COMPARE_RULES = { maxProposals: 70, graceHours: 3 };
export const proposalCount = (s: JobStats) =>
  s.proposals ?? (s.proposals_tier ? TIER_GUESS.find(([re]) => re.test(s.proposals_tier!))?.[1] ?? null : null);

/** Why Compare competition removes this job, or null to keep it. publishedAt: the job's posting time (ISO) if known. */
export function compareDropReason(s: JobStats, publishedAt?: string | null, now = Date.now()): string | null {
  if (s.closed) return "Job is closed";
  if ((s.hired ?? 0) > 0) return `Client already hired (${s.hired})`;
  if (s.proposals != null && s.proposals > COMPARE_RULES.maxProposals) return `${s.proposals} proposals: too crowded (over ${COMPARE_RULES.maxProposals})`;
  const ageH = publishedAt && Date.parse(publishedAt) ? (now - Date.parse(publishedAt)) / 3_600_000 : Infinity;
  if (ageH < COMPARE_RULES.graceHours) return null; // too new to expect client activity yet
  const activityKnown = s.invites_sent != null || s.interviewing != null || s.offered != null;
  if (!activityKnown) return "No client activity data from Upwork";
  if ((s.invites_sent ?? 0) === 0 && (s.interviewing ?? 0) === 0 && (s.offered ?? 0) === 0)
    return `Client inactive: no invites or interviews after ${Number.isFinite(ageH) ? `${Math.floor(ageH)} h` : "posting"}`;
  return null;
}

/** Getting in early: a job this new with this few proposals is the best moment to bid. */
export const EARLY = { hours: 2, proposals: 15 };

/** 1 for a job posted within EARLY.hours, falling to 0 at 48 h; null when the posting time is unknown. */
export function freshness(publishedAt?: string | null, now = Date.now()): number | null {
  const t = publishedAt ? Date.parse(publishedAt) : NaN;
  if (!Number.isFinite(t)) return null;
  const h = (now - t) / 3_600_000;
  return h <= EARLY.hours ? 1 : Math.max(0, 1 - (h - EARLY.hours) / 46);
}

/**
 * Ranks jobs against each other: best = the highest chance the client opens your proposal and hires you. Weights:
 * crowding 35% (fewer proposals), freshness 20% (posted under 2 h ago is best), client activity 25% (invites/interviews
 * prove the client is reviewing applicants now; a little is best, a lot means the shortlist is filling), client quality
 * 20% (hire rate, feedback, spend). Early jobs (under 2 h, under 15 proposals) get a bonus. Offers push a job down.
 */
export function rankByCompetition(items: { id: string; stats: JobStats; publishedAt?: string | null }[], now = Date.now()): Map<string, JobStats> {
  const fresh = items.map((it) => freshness(it.publishedAt, now));
  const spend = percentiles(items.map(({ stats: s }) => s.client_spend), false);
  const crowd = items.map(({ stats: s }) => proposalCount(s));
  const activity = items.map(({ stats: s }) => {
    if (s.interviewing == null && s.invites_sent == null) return null;
    const a = (s.interviewing ?? 0) + (s.invites_sent ?? 0) * 0.5;
    return a === 0 ? 0 : a <= 6 ? 1 : Math.max(0.3, 1 - (a - 6) / 20); // active but not saturated scores highest
  });
  const hire = percentiles(items.map(({ stats: s }) => s.client_hire_rate), false);
  const feedback = percentiles(items.map(({ stats: s }) => s.client_feedback), false);
  const pCrowd = percentiles(crowd, true), pPressure = activity;
  const weighted = (parts: [number | null, number][]) => {
    const used = parts.filter(([v]) => v != null) as [number, number][];
    const total = used.reduce((a, [, w]) => a + w, 0);
    return total ? used.reduce((a, [v, w]) => a + v * w, 0) / total : 0.5;
  };
  const scored = items.map((it, i) => {
    const s = it.stats;
    const clientQ = weighted([[hire[i], 1], [feedback[i], 1], [spend[i], 1]]);
    let raw = weighted([[pCrowd[i], 0.35], [fresh[i], 0.2], [pPressure[i], 0.25],
      [hire[i] == null && feedback[i] == null && spend[i] == null ? null : clientQ, 0.2]]);
    if (fresh[i] === 1 && crowd[i] != null && crowd[i]! < EARLY.proposals) raw = Math.min(1, raw + 0.15); // get in early
    if (s.closed || (s.hired ?? 0) > 0 || (s.offered ?? 0) > 0) raw *= 0.25; // already moving: a weaker bet than an untouched job
    return { id: it.id, stats: s, raw, crowd: crowd[i] };
  });
  scored.sort((a, b) => b.raw - a.raw || (a.crowd ?? 1e9) - (b.crowd ?? 1e9));
  const out = new Map<string, JobStats>();
  scored.forEach((x, i) => {
    const s = x.stats;
    const f = fresh[items.findIndex((it) => it.id === x.id)];
    const why = [
      f === 1 && x.crowd != null && x.crowd < EARLY.proposals ? "early: under 2 h, few proposals" : null,
      s.closed ? "closed" : null,
      s.proposals != null ? `${s.proposals} proposals` : s.proposals_tier ? `${s.proposals_tier} proposals` : "proposal count unknown",
      s.interviewing ? `${s.interviewing} interviewing` : null,
      s.invites_sent ? `${s.invites_sent} invited` : null,
      s.hired ? `${s.hired} hired` : null,
      s.offered ? `${s.offered} offered` : null,
      s.client_hire_rate != null ? `client hires ${Math.round(s.client_hire_rate)}%` : null,
    ].filter(Boolean).join(" · ");
    out.set(x.id, { ...s, competition_score: Math.round(x.raw * 100), competition_rank: i + 1, compared_with: scored.length, competition_why: why });
  });
  return out;
}

export interface JobDetail {
  description?: string;
  client_spend_total?: number | null;
  client_hire_rate_percent?: number | null;
  client_feedback_score?: number | null;
  client_jobs_posted?: number | null;
  client_hires?: number | null;      // client_record.jobs_with_hires: jobs this client has ever hired on
  job_interviewing?: number | null;  // jobActivity.totalInvitedToInterview on THIS posting: is the client actively hiring now?
  job_hired?: number | null;         // jobActivity.totalHired on THIS posting
  hourly_min?: number | null;
  hourly_max?: number | null;
  connects_cost?: number | null;
  applied?: boolean;
  can_apply?: boolean;
  bid_stats?: string | null; // only on Freelancer Plus
  screening_questions?: string[]; // the client's questions the proposal must answer
  client_avg_hourly_paid?: number | null; // USD/hr the client has paid on average (-1/null unknown)
  client_hires_mostly?: string | null;    // "developers" | "non-developers" | "mixed" | "" from the client's past hires
}

export interface SuggestedBid {
  amount: number;
  unit: "hour" | "fixed";
  reason: string;
}

export interface JobDraft {
  cover_letter: string;
  generated_at?: string;
  resume_highlights: string[];
  portfolio_picks?: { name: string; why: string }[]; // 4 real projects to attach to the proposal
  questions?: string[];
  answers?: { question: string; answer: string }[]; // one answer per screening question of the job
  bid?: { amount: number; unit: "hour" | "fixed"; reason: string }; // the Writer's final bid
  resume?: TailoredResume; // roadmap H3: the resume tailored to this job (drafts written before H have none)
  before_sending?: string[]; // things the freelancer must do before sending (e.g. record the Loom the client asked for)
}

// Free checks (no tokens) that drop obvious misses before Claude sees a job. Kept lenient on purpose: anything
// unknown passes and is left to the Filter agent. These are the defaults; the Filter & rank card can change them.
export const GATES = {
  requireVerifiedPayment: true,
  skipCrowded: false,                       // off: 50+ proposal jobs go to the ranking, which lowers their win chance
  maxProposalsTier: /50\+|more than 50/i,   // proposals_tier text that means too crowded
  minHourlyMax: 10,                         // USD/hr: drop hourly jobs whose top rate is below this (low while building reviews)
  minFixed: 30,                             // USD: drop fixed-price jobs below this (small starter tasks are welcome)
  minHireRateWhenExperienced: 40,           // %: clients with 3+ posts who hire on fewer than this share of jobs
  requireHiredBefore: true,                 // drop clients who have never hired anyone on Upwork (ghost / window-shopping posts)
};

export type Gates = typeof GATES;

// The defaults with the Filter & rank card's overrides applied.
export function gatesFrom(o: { gateMinHourly?: number; gateMinFixed?: number; gateSkipCrowded?: boolean; gateRequireVerified?: boolean }): Gates {
  return {
    ...GATES,
    minHourlyMax: o.gateMinHourly ?? GATES.minHourlyMax,
    minFixed: o.gateMinFixed ?? GATES.minFixed,
    skipCrowded: o.gateSkipCrowded ?? GATES.skipCrowded,
    requireVerifiedPayment: o.gateRequireVerified ?? GATES.requireVerifiedPayment,
  };
}

// Shortlist = the best `percent`% of what was found (the Filter & rank agent's Shortlist % setting), at least 1.
export function shortlistSize(found: number, percent = 10) {
  return Math.max(1, Math.ceil((found * percent) / 100));
}

// Stored jobs are deleted after this many days unless you bid on them (Upwork's retention terms aren't published).
export const JOB_RETENTION_DAYS = 30;
