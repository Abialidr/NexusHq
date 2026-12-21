// Regression tests for niche opportunity scoring. Run: npm test (node --test, Node 24 strips types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import { boostFor, combineSpend, connectsDecision, evaluateOpportunity, istDay, parseCompetition, type OpportunityEvidence } from "./opportunity.ts";

const now = Date.parse("2026-12-21T10:00:00Z");
const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

// A perfect founder job: core niche, real prototype, launch deadline, strong fit, cheap, few proposals.
const best: OpportunityEvidence = {
  niche_fit: "core", prototype_evidence: "Lovable app on Supabase, auth breaks in production", buying_intent: "exceptional",
  client_type: "solo_founder", founder_evidence: "\"my app\", launching next week", engagement: "flexible", technical_fit: 25,
  credibility: 8, long_term: 5, product_type: "saas", connects_cost: 8, can_apply: true,
};
const ctx = { now, remainingToday: 30, budgetConfidence: "complete" as const };
const job = (proposals: string, minutes = 20) => ({ proposals_tier: proposals, published_date: minsAgo(minutes) });

test("score is exactly 100 at most", () => {
  const r = evaluateOpportunity(job("Less than 5", 5), { ...best, connects_cost: 4, credibility: 10 }, ctx);
  assert.equal(r.score, 100);
  assert.equal(r.tier, "diamond");
});

test("DIAMOND needs strong buying intent; 85+ falls back to GOLD with gaps", () => {
  const r = evaluateOpportunity(job("Less than 5", 5), { ...best, connects_cost: 4, buying_intent: "good" }, ctx);
  assert.ok(r.score >= 85, `score ${r.score}`);
  assert.equal(r.tier, "gold");
  assert.deepEqual(r.diamond_gaps, ["buying intent below excellent"]);
});

test("Lovable + founder + few applicants without prototype or intent is not DIAMOND", () => {
  const r = evaluateOpportunity(job("Less than 5", 5), { ...best, prototype_evidence: "", buying_intent: "low" }, ctx);
  assert.notEqual(r.tier, "diamond");
});

test("each DIAMOND gate is enforced", () => {
  const gates: [Partial<OpportunityEvidence>, string][] = [
    [{ technical_fit: 15 }, "technical fit below strong"],
    [{ client_type: "team" }, "not a founder or small-business owner"],
    [{ engagement: "unclear" }, "working arrangement not confirmed flexible"],
    [{ credibility: 4 }, "credibility below 6"],
    [{ connects_cost: null }, "Connects cost unknown"],
    [{ can_apply: undefined }, "application eligibility unconfirmed"],
  ];
  for (const [change, gap] of gates) {
    const r = evaluateOpportunity(job("Less than 5", 5), { ...best, ...change }, ctx);
    assert.notEqual(r.tier, "diamond", gap);
  }
  assert.notEqual(evaluateOpportunity(job("15 to 20", 5), best, ctx).tier, "diamond", "competition 15+");
});

test("off-niche is always watchlist", () => {
  assert.equal(evaluateOpportunity(job("Less than 5", 5), { ...best, niche_fit: "off" }, ctx).tier, "watchlist");
});

test("competition parsing", () => {
  assert.equal(parseCompetition("Less than 5").bucket, "lt5");
  assert.equal(parseCompetition("5 to 10").bucket, "5-10");
  assert.equal(parseCompetition("10 to 15").bucket, "10-15");
  assert.equal(parseCompetition("15 to 20").bucket, "15-20");
  assert.equal(parseCompetition("20 to 50").bucket, "gt20");
  assert.equal(parseCompetition("50+").bucket, "gt20");
  assert.equal(parseCompetition("7 proposals").count, 7);
  assert.equal(parseCompetition("").bucket, "unknown");
  assert.equal(parseCompetition(null).bucket, "unknown");
});

test("boost table, clamp and budget certainty", () => {
  assert.equal(boostFor("diamond", "lt5", 8, 30, "complete").boost, 0);
  assert.equal(boostFor("diamond", "5-10", 8, 30, "complete").boost, 8);
  assert.equal(boostFor("gold", "5-10", 8, 30, "complete").boost, 4);
  assert.equal(boostFor("diamond", "10-15", 8, 30, "complete").boost, 15);
  assert.equal(boostFor("gold", "10-15", 8, 30, "complete").boost, 6);
  assert.equal(boostFor("diamond", "15-20", 8, 30, "complete").boost, null);
  assert.equal(boostFor("gold", "gt20", 8, 30, "complete").boost, 0);
  assert.equal(boostFor("diamond", "10-15", 8, 12, "complete").boost, 4, "remaining 12 - base 8");
  assert.equal(boostFor("diamond", "10-15", 8, 5, "complete").boost, 0, "never negative");
  assert.equal(boostFor("diamond", "10-15", 8, 30, "estimated").boost, null, "no boost when budget uncertain");
  assert.equal(boostFor("diamond", "unknown", 8, 30, "complete").boost, null);
  assert.equal(boostFor("silver", "10-15", 8, 30, "complete").boost, 0);
});

test("Connects decisions", () => {
  assert.equal(connectsDecision(8, "gold"), "ok");
  assert.equal(connectsDecision(10, "gold"), "ok");
  assert.equal(connectsDecision(14, "gold"), "defer");
  assert.equal(connectsDecision(14, "diamond"), "over_cap");
  assert.equal(connectsDecision(18, "diamond"), "defer");
  assert.equal(connectsDecision(null, "diamond"), "hold");
  const r = evaluateOpportunity(job("Less than 5", 5), { ...best, connects_cost: 14 }, ctx);
  assert.equal(r.tier, "diamond");
  assert.equal(r.over_cap, true);
});

test("spend: ledger and manual never add up, confidence carried", () => {
  assert.deepEqual(combineSpend(null, null), { spent: null, remaining: null, confidence: "unknown", source: "none" });
  assert.equal(combineSpend({ spent: 15, complete: true }, 8).spent, 15);
  assert.equal(combineSpend({ spent: 15, complete: true }, 20).spent, 20);
  assert.equal(combineSpend({ spent: 15, complete: true }, 20).source, "manual");
  assert.equal(combineSpend({ spent: 15, complete: false }, null).confidence, "estimated");
  assert.equal(combineSpend(null, 12).confidence, "estimated");
  assert.equal(combineSpend({ spent: 40, complete: true }, null).remaining, 0);
});

test("IST day boundary", () => {
  assert.equal(istDay(Date.parse("2026-12-21T18:29:00Z")), "2026-12-21");
  assert.equal(istDay(Date.parse("2026-12-21T18:31:00Z")), "2026-12-22");
});
