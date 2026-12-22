import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export async function prepareScoutSession(db: SupabaseClient, focus: string, options: { fresh?: boolean; postedAfter?: string; postedBefore?: string }) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const since = new Date(day + "T00:00:00+05:30").toISOString();
  const scope = JSON.stringify([focus.trim(), options.postedAfter ?? "", options.postedBefore ?? ""]);
  const { data, error } = await db.from("job_runs").select("id,scout_session_id,scout_scope").gte("started_at", since).eq("focus", focus).order("started_at", { ascending: false });
  if (error) {
    if (!options.fresh && /scout_session_id|scout_scope/.test(error.message)) return { id: undefined, scope, accepted: 0, gold: 0 };
    throw new Error(`Reading Scout sessions: ${error.message}`);
  }
  const latest = (data ?? []).find((r) => r.scout_scope === scope && r.scout_session_id);
  const id = !options.fresh && latest ? String(latest.scout_session_id) : randomUUID();
  const ids = options.fresh ? [] : (data ?? []).filter((r) => r.scout_session_id === id || (!latest && !options.postedAfter && !options.postedBefore && !r.scout_session_id)).map((r) => r.id);
  if (!options.fresh && !latest && ids.length) {
    const { error: updateError } = await db.from("job_runs").update({ scout_session_id: id, scout_scope: scope }).in("id", ids);
    if (updateError) throw new Error(updateError.message);
    const { data: notes } = await db.from("search_scratchpad").select("section,body").eq("day", day);
    if (notes?.length) {
      const { error: notesError } = await db.from("scout_session_scratchpad").upsert(notes.map((note) => ({ session_id: id, ...note })));
      if (notesError) throw new Error(notesError.message);
    }
  }
  let accepted = 0, gold = 0;
  if (ids.length) {
    for (let offset = 0;; offset += 500) {
      const { data: rows, error: readError } = await db.from("jobs").select("id,summary").in("run_id", ids).order("id").range(offset, offset + 499);
      if (readError) throw new Error(readError.message);
      for (const row of rows ?? []) {
        const tier = row.summary?.opportunity?.tier;
        if (tier && tier !== "watchlist" && tier !== "low") {
          accepted++;
          if (tier === "gold" || tier === "diamond") gold++;
        }
      }
      if (!rows || rows.length < 500) break;
    }
  }
  return { id, scope, accepted, gold };
}
