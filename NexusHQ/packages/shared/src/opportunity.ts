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

export function scoreComponents(job: { published_date?: string | null; proposals_tier?: string | null }, e: OpportunityEvidence, now = Date.now()) {
  const niche = (["core", "adjacent", "off"].includes(String(e.niche_fit)) ? e.niche_fit : "off") as NicheFit;
  const hasPrototype = Boolean(String(e.prototype_evidence ?? "").trim());
  const intent = (["exceptional", "excellent", "good", "low"].includes(String(e.buying_intent)) ? e.buying_intent : "low") as BuyingIntent;
  const founderScores: Record<string, number> = { solo_founder: 15, likely_founder: 13, owner: 11, team: 7, unknown: 5, agency: 2 };
  const clientType = String(e.founder_evidence ?? "").trim() && Object.hasOwn(founderScores, String(e.client_type)) ? String(e.client_type) : "unknown";
  const engagement = e.engagement === "flexible" ? 1 : e.engagement === "incompatible" ? 0 : 0.6;
  const age = job.published_date ? (now - Date.parse(job.published_date)) / 60000 : NaN;
  const minutes = Number.isFinite(age) && age >= 0 ? age : null;
  const cost = typeof e.connects_cost === "number" && Number.isInteger(e.connects_cost) && e.connects_cost >= 0 ? e.connects_cost : null;
  const competition = parseCompetition(job.proposals_tier);
  const longTerm = pick(e.long_term, [1, 3, 5], 1);
  const components = {
    niche: Math.max(0, ({ core: 20, adjacent: 10, off: 0 } as const)[niche] - (hasPrototype ? 0 : 5)),
    buying_intent: ({ exceptional: 15, excellent: 11, good: 7, low: 2 } as const)[intent],
    founder: Math.round(founderScores[clientType]! * engagement),
    competition: competition.points,
    technical_fit: ({ 0: 0, 10: 4, 15: 6, 20: 8, 25: 10 } as Record<number, number>)[pick(e.technical_fit, [0, 10, 15, 20, 25], 0)]!,
    connects: cost === null ? 2 : cost <= 6 ? 10 : cost <= 10 ? 8 : cost <= 16 ? 3 : 0,
    credibility: ({ 0: 0, 4: 2, 6: 3, 8: 4, 10: 5 } as Record<number, number>)[pick(e.credibility, [0, 4, 6, 8, 10], 4)]!,
    freshness: minutes === null ? 2 : minutes < 30 ? 5 : minutes < 120 ? 4 : minutes < 360 ? 3 : minutes < 1440 ? 2 : 1,
    repeat: Math.min(5, ({ 1: 1, 3: 2, 5: 3 } as Record<number, number>)[longTerm]! + (EVOLVING.has(String(e.product_type)) ? 2 : 0)),
  };
  return { components, niche, hasPrototype, intent, clientType, minutes, cost, competition };
}

type Scored = ReturnType<typeof scoreComponents>;

// Every DIAMOND requirement the job misses (empty = all gates pass).
export function diamondGaps(s: Scored, e: OpportunityEvidence, diamondMax: number): string[] {
  const gaps: string[] = [];
  if (s.niche !== "core") gaps.push("not core niche");
  if (!s.hasPrototype) gaps.push("no prototype evidence");
  if (s.intent !== "excellent" && s.intent !== "exceptional") gaps.push("buying intent below excellent");
  if (s.components.technical_fit < 8) gaps.push("technical fit below strong");
  if (!["solo_founder", "likely_founder", "owner"].includes(s.clientType)) gaps.push("not a founder or small-business owner");
  if (e.engagement !== "flexible") gaps.push("working arrangement not confirmed flexible");
  if (pick(e.credibility, [0, 4, 6, 8, 10], 4) < 6) gaps.push("credibility below 6");
  if (s.cost === null) gaps.push("Connects cost unknown");
  else if (s.cost > diamondMax) gaps.push(`Connects ${s.cost} above ${diamondMax}`);
  if (s.competition.count === null || s.competition.count >= 15) gaps.push("competition not under 15");
  if (e.can_apply !== true) gaps.push("application eligibility unconfirmed");
  return gaps;
}

export function tierFor(score: number, niche: NicheFit, gaps: string[]): Tier {
  if (niche === "off") return "watchlist";
  if (score >= 85 && gaps.length === 0) return "diamond";
  if (score >= 75) return "gold";
  if (score >= 60) return "silver";
  return "watchlist";
}

export function connectsDecision(cost: number | null, tier: Tier, maxBase: number = CONNECTS_DEFAULTS.maxBase, diamondMax: number = CONNECTS_DEFAULTS.diamondMax): ConnectsDecision {
  if (cost === null) return "hold";
  if (cost <= maxBase) return "ok";
  if (tier === "diamond" && cost <= diamondMax) return "over_cap";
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
    diamond_gaps: score >= 85 && tier !== "diamond" ? gaps : [],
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
