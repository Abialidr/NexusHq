// Daily Connects budget: balance readings go into connects_ledger (migration 20261221120000) through an atomic SQL
// function; today's spend combines that ledger with manually recorded bid outcomes (combineSpend, shared).
import type { SupabaseClient } from "@supabase/supabase-js";
import { combineSpend, istDay, type JobSummary } from "@nexushq/shared";

export const DAILY_CONNECTS = Number(process.env.NEXUSHQ_DAILY_CONNECTS ?? 30);

// Records one Connects balance reading. Never throws: a missing table or bad value only loses this reading.
export async function recordBalance(supabase: SupabaseClient, balance: unknown, source: "scout" | "sync"): Promise<string> {
  const n = typeof balance === "number" ? balance : Number(balance);
  if (!Number.isInteger(n) || n < 0 || n > 100_000) return `ignored: "${String(balance)}" is not a Connects balance`;
  const { data, error } = await supabase.rpc("record_connects_balance", { p_balance: n, p_source: source });
  if (error) return `not recorded: ${error.message}`;
  const row = data as { spent: number; complete: boolean } | null;
  return `recorded ${n} Connects; spent today ${row?.spent ?? 0}${row?.complete ? "" : " (estimated)"}`;
}

export type SpendToday = ReturnType<typeof combineSpend> & { since: string | null };

export async function spendToday(supabase: SupabaseClient, daily = DAILY_CONNECTS): Promise<SpendToday> {
  const day = istDay();
  const [ledger, bids] = await Promise.all([
    supabase.from("connects_ledger").select("spent, complete, first_read_at").eq("day", day).maybeSingle(),
    supabase.from("jobs").select("summary").eq("stage", "bid").eq("summary->outcome->>submitted_on", day),
  ]);
  const rows = (bids.data ?? []) as { summary: JobSummary }[];
  const known = rows.filter((r) => r.summary?.outcome && (r.summary.outcome.base !== null || r.summary.outcome.boost !== null));
  const manual = known.length ? known.reduce((t, r) => t + (r.summary.outcome!.base ?? 0) + (r.summary.outcome!.boost ?? 0), 0) : null;
  const l = ledger.error ? null : (ledger.data as { spent: number; complete: boolean; first_read_at: string } | null);
  return { ...combineSpend(l ? { spent: l.spent, complete: l.complete } : null, manual, daily), since: l?.first_read_at ?? null };
}

export function describeSpend(s: SpendToday, daily = DAILY_CONNECTS): string {
  if (s.confidence === "unknown") return `Connects today: unknown (no balance reading or logged bid yet) — boosts disabled`;
  return `Connects today: ${s.spent}/${daily} spent, ${s.remaining} left (${s.confidence}, from ${s.source})` +
    (s.confidence !== "complete" ? " — boosts disabled" : "");
}
