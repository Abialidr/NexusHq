// Regression tests for hire-chance opportunity scoring. Run: npm test (node --test, Node 24 strips types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import { boostFor, combineSpend, connectsDecision, evaluateOpportunity, istDay, parseCompetition, type OpportunityEvidence } from "./opportunity.ts";

const now = Date.parse("2026-12-21T10:00:00Z");
const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

// A client very likely to hire: few proposals, nobody interviewing, urgent, hires often, verified, clear scope, cheap.
const best: OpportunityEvidence = {
  niche_fit: "core", buying_intent: "exceptional", client_type: "solo_founder", engagement: "flexible",
  credibility: 10, client_hire_rate: 80, payment_verified: true, scope_clarity: "clear", interviewing: 0,
  connects_cost: 6, can_apply: true,
};
const ctx = { now, remainingToday: 30, budgetConfidence: "complete" as const };
const job = (proposals: string, minutes = 20) => ({ proposals_tier: proposals, published_date: minsAgo(minutes) });

test("score is exactly 100 at most", () => {
  const r = evaluateOpportunity(job("Less than 5", 5), best, ctx);
  assert.equal(r.score, 100);
  assert.equal(r.tier, "diamond");
});

test("skills are not scored: technical_fit does not change the score", () => {
  const a = evaluateOpportunity(job("5 to 10"), { ...best, technical_fit: 0 }, ctx);
  const b = evaluateOpportunity(job("5 to 10"), { ...best, technical_fit: 25 }, ctx);
  assert.equal(a.score, b.score);
});

test("tiers: DIAMOND 80+, GOLD 65+, SILVER 50+, else watchlist", () => {
  assert.equal(evaluateOpportunity(job("Less than 5", 5), best, ctx).tier, "diamond");
  const gold = evaluateOpportunity(job("10 to 15", 600), { ...best, buying_intent: "good" }, ctx);
  assert.ok(gold.score >= 65 && gold.score < 80, `gold ${gold.score}`);
  assert.equal(gold.tier, "gold");
  const silver = evaluateOpportunity(job("20 to 50", 2000), { ...best, buying_intent: "good", interviewing: 3 }, ctx);
  assert.ok(silver.score >= 50 && silver.score < 65, `silver ${silver.score}`);
  assert.equal(silver.tier, "silver");
  const low = evaluateOpportunity(job("50+", 3000), { ...best, buying_intent: "low", scope_clarity: "unrealistic", credibility: 4 }, ctx);
  assert.equal(low.tier, "watchlist");
});

test("crowded posts with many interviews lose hire chance", () => {
  const open = evaluateOpportunity(job("5 to 10"), best, ctx).score;
  const busy = evaluateOpportunity(job("5 to 10"), { ...best, interviewing: 6 }, ctx).score;
  assert.equal(open - busy, 8);
});

test("DIAMOND gates are hiring facts only", () => {
  const gates: [Partial<OpportunityEvidence>, string][] = [
    [{ credibility: 4 }, "client credibility below 6"],
    [{ connects_cost: null }, "Connects cost unknown"],
    [{ can_apply: undefined }, "application eligibility unconfirmed"],
    [{ engagement: "incompatible" }, "working arrangement incompatible"],
  ];
  for (const [change, gap] of gates) {
    const r = evaluateOpportunity(job("Less than 5", 5), { ...best, ...change }, ctx);
    assert.notEqual(r.tier, "diamond", gap);
  }
});

test("impossible work (niche off) is always watchlist", () => {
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

test("Connects: 10 for all, 16 for 65+ (GOLD/DIAMOND)", () => {
  assert.equal(connectsDecision(10, "silver"), "ok");
  assert.equal(connectsDecision(14, "silver"), "defer");
  assert.equal(connectsDecision(14, "gold"), "ok");
  assert.equal(connectsDecision(16, "diamond"), "ok");
  assert.equal(connectsDecision(18, "diamond"), "defer");
  assert.equal(connectsDecision(null, "diamond"), "hold");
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
