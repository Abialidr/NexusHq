// Opportunity scoring for the "AI prototype -> production" niche: pure functions shared by the worker (Scout's
// accept_job) and the admin (Job radar), covered by opportunity.test.ts. Exactly 100 points; DIAMOND additionally
// needs every gate in diamondGaps(); an 85+ job that misses a gate falls back to GOLD with the gaps listed.

export type NicheFit = "core" | "adjacent" | "off";
export type BuyingIntent = "exceptional" | "excellent" | "good" | "low";
export type Tier = "diamond" | "gold" | "silver" | "watchlist" | "low";
export type CompetitionBucket = "lt5" | "5-10" | "10-15" | "15-20" | "gt20" | "unknown";
export type BudgetConfidence = "complete" | "estimated" | "unknown";
export type ConnectsDecision = "ok" | "over_cap" | "defer" | "hold";

export const PRODUCT_TYPES = ["saas", "internal_tool", "marketplace", "booking", "subscription", "dashboard", "automation",
  "ai_app", "mobile_app", "website", "portfolio", "other"] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];
// Products with a reason to keep evolving (payments, features, maintenance): repeat-business potential.
const EVOLVING = new Set<string>(["saas", "internal_tool", "marketplace", "booking", "subscription", "dashboard", "automation", "ai_app", "mobile_app"]);

export const CONNECTS_DEFAULTS = { maxBase: 10, diamondMax: 16, daily: 30 } as const;

export interface OpportunityEvidence {
  technical_fit?: number;          // 0/10/15/20/25 (Scout)
  client_type?: string;            // solo_founder | likely_founder | owner | team | unknown | agency
  founder_evidence?: string;
  credibility?: number;            // 0/4/6/8/10
  long_term?: number;              // 1/3/5
  connects_cost?: number | null;
  can_apply?: boolean;
  engagement?: string;             // flexible | unclear | incompatible
  niche_fit?: string;
  prototype_evidence?: string;
  buying_intent?: string;
  product_type?: string;
  interviewing?: number | null;    // clients already interviewing on this post
  client_hire_rate?: number | null; // percent; null = new client
  payment_verified?: boolean | null;
  scope_clarity?: string;          // clear | vague | unrealistic
}

export interface ScoreContext {
  maxBase?: number;
  diamondMax?: number;
  remainingToday?: number | null;  // daily budget minus today's spend; null when unknown
  budgetConfidence?: BudgetConfidence;
  now?: number;
}

const pick = (value: unknown, choices: number[], fallback: number) =>
  typeof value === "number" && choices.includes(value) ? value : fallback;

// Upwork proposal tiers: "Less than 5", "5 to 10", "10 to 15", "15 to 20", "20 to 50", "50+", or an exact count.
export function parseCompetition(tier: unknown): { count: number | null; bucket: CompetitionBucket; points: number } {
  const t = String(tier ?? "").trim().toLowerCase();
  if (!t) return { count: null, bucket: "unknown", points: 6 };
  if (/^(fewer than|less than|under)\s*5\b/.test(t)) return { count: 0, bucket: "lt5", points: 15 };
  if (/^50\s*\+/.test(t)) return { count: 50, bucket: "gt20", points: 0 };
  const range = /^(\d+)\s*(?:to|[-–])\s*(\d+)/.exec(t);
  const exact = /^(\d+)(?:\s+proposals?)?$/.exec(t);
  const count = range ? Number(range[1]) : exact ? Number(exact[1]) : null;
  if (count === null) return { count: null, bucket: "unknown", points: 6 };
  const bucket: CompetitionBucket = count < 5 ? "lt5" : count < 10 ? "5-10" : count < 15 ? "10-15" : count < 20 ? "15-20" : "gt20";
  const points = count < 5 ? 15 : count < 10 ? 13 : count < 15 ? 10 : count < 20 ? 7 : count < 50 ? 3 : 0;
  return { count, bucket, points };
}

// HIRE-CHANCE score (100): how likely THIS client invites the freelancer to interview or hires them. Skills are not
// points; "can't do it at all" is a gate (niche_fit "off" → watchlist). Competition 25 · freshness 15 · buying intent 20 ·
// client hires 25 · clear realistic scope 10 · Connects 5.
export function scoreComponents(job: { published_date?: string | null; proposals_tier?: string | null }, e: OpportunityEvidence, now = Date.now()) {
  const niche = (["core", "adjacent", "off"].includes(String(e.niche_fit)) ? e.niche_fit : "adjacent") as NicheFit;
  const hasPrototype = Boolean(String(e.prototype_evidence ?? "").trim());
  const intent = (["exceptional", "excellent", "good", "low"].includes(String(e.buying_intent)) ? e.buying_intent : "good") as BuyingIntent;
  const typePts: Record<string, number> = { solo_founder: 5, likely_founder: 5, owner: 5, team: 3, unknown: 2, agency: 0 };
  const clientType = Object.hasOwn(typePts, String(e.client_type)) ? String(e.client_type) : "unknown";
  const age = job.published_date ? (now - Date.parse(job.published_date)) / 60000 : NaN;
  const minutes = Number.isFinite(age) && age >= 0 ? age : null;
  const cost = typeof e.connects_cost === "number" && Number.isInteger(e.connects_cost) && e.connects_cost >= 0 ? e.connects_cost : null;
  const competition = parseCompetition(job.proposals_tier);
  const interviewing = typeof e.interviewing === "number" && e.interviewing >= 0 ? e.interviewing : 0;
  const compBase = competition.count === null ? 10 : competition.count < 5 ? 25 : competition.count < 10 ? 21 : competition.count < 15 ? 16
    : competition.count < 20 ? 11 : competition.count < 50 ? 5 : 0;
  const hireRate = typeof e.client_hire_rate === "number" ? e.client_hire_rate : null;
  const components = {
    competition: Math.max(0, compBase - (interviewing >= 5 ? 8 : interviewing >= 2 ? 4 : 0)),
    freshness: minutes === null ? 5 : minutes < 30 ? 15 : minutes < 120 ? 12 : minutes < 360 ? 9 : minutes < 1440 ? 6 : 3,
    buying_intent: ({ exceptional: 20, excellent: 15, good: 10, low: 4 } as const)[intent],
    client: pick(e.credibility, [0, 4, 6, 8, 10], 4)
      + (hireRate === null ? 3 : hireRate >= 60 ? 6 : hireRate >= 30 ? 4 : 1)
      + (e.payment_verified === true ? 4 : e.payment_verified === false ? 1 : 2)
      + typePts[clientType]!,
    scope: e.scope_clarity === "clear" ? 10 : e.scope_clarity === "unrealistic" ? 0 : 5,
    connects: cost === null ? 1 : cost <= 6 ? 5 : cost <= 10 ? 4 : cost <= 16 ? 2 : 0,
  };
  return { components, niche, hasPrototype, intent, clientType, minutes, cost, competition };
}

type Scored = ReturnType<typeof scoreComponents>;

// What stops an 80+ job from being DIAMOND (empty = DIAMOND). Hiring facts only, never skills.
export function diamondGaps(s: Scored, e: OpportunityEvidence, diamondMax: number): string[] {
  const gaps: string[] = [];
  if (e.engagement === "incompatible") gaps.push("working arrangement incompatible");
  if (pick(e.credibility, [0, 4, 6, 8, 10], 4) < 6) gaps.push("client credibility below 6");
  if (s.cost === null) gaps.push("Connects cost unknown");
  else if (s.cost > diamondMax) gaps.push(`Connects ${s.cost} above ${diamondMax}`);
  if (e.can_apply !== true) gaps.push("application eligibility unconfirmed");
  return gaps;
}

// DIAMOND 80+ · GOLD 65+ · SILVER 50+ (all drafted and notified) · watchlist below 50 or impossible work.
export function tierFor(score: number, niche: NicheFit, gaps: string[]): Tier {
  if (niche === "off") return "watchlist";
  if (score >= 80 && gaps.length === 0) return "diamond";
  if (score >= 65) return "gold";
  if (score >= 50) return "silver";
  return "watchlist";
}

// Base cap for everything; GOLD/DIAMOND (65+) may cost up to diamondMax. Above that: defer.
export function connectsDecision(cost: number | null, tier: Tier, maxBase: number = CONNECTS_DEFAULTS.maxBase, diamondMax: number = CONNECTS_DEFAULTS.diamondMax): ConnectsDecision {
  if (cost === null) return "hold";
  if (cost <= maxBase) return "ok";
  if ((tier === "diamond" || tier === "gold") && cost <= diamondMax) return "ok";
  return "defer";
}

// Maximum boost by competition, clamped to what's left today after the base cost. null = no recommendation
// (cost, competition or today's budget not known for sure); "manual" cases also return null with a note.
export function boostFor(tier: Tier, bucket: CompetitionBucket, cost: number | null, remainingToday: number | null | undefined,
  confidence: BudgetConfidence = "unknown"): { boost: number | null; note: string } {
  if (tier !== "diamond" && tier !== "gold") return { boost: 0, note: "no boost below GOLD" };
  if (cost === null) return { boost: null, note: "Connects cost unknown" };
  if (bucket === "unknown") return { boost: null, note: "competition unknown" };
  if (confidence !== "complete" || remainingToday == null) return { boost: null, note: "today's Connects spend not known for sure" };
  const table: Record<Exclude<CompetitionBucket, "unknown">, [number | "manual", number]> = {
    lt5: [0, 0], "5-10": [8, 4], "10-15": [15, 6], "15-20": ["manual", 0], gt20: ["manual", 0],
  };
  const max = table[bucket][tier === "diamond" ? 0 : 1];
  if (max === "manual") return { boost: null, note: "crowded: boost is your call" };
  return { boost: Math.max(0, Math.min(max, remainingToday - cost)), note: max === 0 ? "few proposals: no boost needed" : `up to ${max}` };
}

export function evaluateOpportunity(job: { published_date?: string | null; proposals_tier?: string | null }, e: OpportunityEvidence, ctx: ScoreContext = {}) {
  const maxBase = ctx.maxBase ?? CONNECTS_DEFAULTS.maxBase;
  const diamondMax = ctx.diamondMax ?? CONNECTS_DEFAULTS.diamondMax;
  const s = scoreComponents(job, e, ctx.now);
  const score = Object.values(s.components).reduce((sum, p) => sum + p, 0);
  const gaps = diamondGaps(s, e, diamondMax);
  const tier = tierFor(score, s.niche, gaps);
  const decision = connectsDecision(s.cost, tier, maxBase, diamondMax);
  const { boost, note } = boostFor(tier, s.competition.bucket, s.cost, ctx.remainingToday, ctx.budgetConfidence);
  return {
    score, tier, components: s.components, niche_fit: s.niche, buying_intent: s.intent, client_type: s.clientType,
    minutes: s.minutes, connects_cost: s.cost, competition_bucket: s.competition.bucket, connects_decision: decision,
    over_cap: decision === "over_cap", boost: decision === "ok" || decision === "over_cap" ? boost : null, boost_note: note,
    diamond_gaps: score >= 80 && tier !== "diamond" ? gaps : [],
  };
}

// Today's Connects spend: the balance ledger (automatic) and manually recorded bids are two views of the same
// spending, so take the larger, never the sum. Confidence is "complete" only when the ledger covered the whole day.
export function combineSpend(ledger: { spent: number; complete: boolean } | null, manualSum: number | null, daily: number = CONNECTS_DEFAULTS.daily) {
  if (!ledger && manualSum === null) return { spent: null, remaining: null, confidence: "unknown" as BudgetConfidence, source: "none" };
  const spent = Math.max(ledger?.spent ?? 0, manualSum ?? 0);
  const confidence: BudgetConfidence = ledger?.complete ? "complete" : "estimated";
  const source = ledger && manualSum !== null && manualSum > ledger.spent ? "manual" : ledger ? "balance" : "manual";
  return { spent, remaining: Math.max(0, daily - spent), confidence, source };
}

// Calendar day in India (IST, UTC+5:30), used for the daily Connects budget.
export function istDay(at: number | Date = Date.now()): string {
  return new Date(+at + 330 * 60_000).toISOString().slice(0, 10);
}
