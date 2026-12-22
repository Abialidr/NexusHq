import test from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { prepareScoutSession } from "./scout-session.ts";

function mockDb() {
  const scope = JSON.stringify(["", "", ""]);
  const runs = [{ id: "r1", scout_scope: scope, scout_session_id: "previous-session" }];
  const jobs = Array.from({ length: 10 }, (_, index) => ({ id: index, summary: { opportunity: { tier: index === 0 ? "gold" : "silver" } } }));
  jobs.push({ id: 10, summary: { opportunity: { tier: "watchlist" } } });
  return { from(table: string) {
    if (table === "job_runs") return { select: () => ({ gte: () => ({ eq: () => ({ order: async () => ({ data: runs, error: null }) }) }) }) };
    if (table === "jobs") return { select: () => ({ in: () => ({ order: () => ({ range: async () => ({ data: jobs, error: null }) }) }) }) };
    throw new Error("unexpected table");
  } } as unknown as SupabaseClient;
}

test("normal Scout resumes today's accepted listings, excluding manual-review results", async () => {
  const result = await prepareScoutSession(mockDb(), "", {});
  assert.equal(result.id, "previous-session");
  assert.equal(result.accepted, 10);
  assert.equal(result.gold, 1);
  assert.equal(25 - result.accepted, 15);
});

test("fresh starts a different session with zero previous results", async () => {
  const result = await prepareScoutSession(mockDb(), "", { fresh: true });
  assert.notEqual(result.id, "previous-session");
  assert.equal(result.accepted, 0);
});
