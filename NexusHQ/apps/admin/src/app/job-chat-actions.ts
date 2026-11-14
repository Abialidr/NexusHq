"use server";

import { JOB_CHAT_HISTORY_LIMIT, JOB_CHAT_MESSAGE_LIMIT, type JobChatTurn } from "@nexushq/shared";
import { requireAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { HOSTED, HOSTED_ONLY_LOCAL } from "@/lib/hosted";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadJobChat(jobId: string): Promise<{ ok: true; turns: JobChatTurn[] } | { ok: false; error: string }> {
  const user = await requireAdmin();
  if (!UUID.test(jobId)) return { ok: false, error: "Unknown job." };
  const db = await createClient();
  const { data, error } = await db.from("commands").select("id, payload, result, status, error, created_at")
    .eq("kind", "draft_job").eq("payload->>mode", "chat").eq("payload->>job_id", jobId)
    .eq("created_by", user.id).order("created_at", { ascending: false }).limit(JOB_CHAT_HISTORY_LIMIT);
  if (error) return { ok: false, error: error.message };
  const turns = (data ?? []).reverse().map((row) => {
    const payload = row.payload as { message?: string };
    const result = row.result as { answer?: string } | null;
    return { id: row.id, question: payload.message ?? "", answer: result?.answer ?? "",
      status: row.status, error: row.error ?? "", created_at: row.created_at };
  });
  return { ok: true, turns };
}

export async function sendJobChat(jobId: string, message: string) {
  const user = await requireAdmin();
  if (HOSTED) return { ok: false as const, error: HOSTED_ONLY_LOCAL };
  if (!UUID.test(jobId)) return { ok: false as const, error: "Unknown job." };
  if (typeof message !== "string" || !message.trim() || message.trim().length > JOB_CHAT_MESSAGE_LIMIT) {
    return { ok: false as const, error: "Write a message between 1 and 4,000 characters." };
  }
  const db = await createClient();
  const { data: job, error: jobError } = await db.from("jobs").select("id").eq("id", jobId).maybeSingle();
  if (jobError || !job) return { ok: false as const, error: jobError?.message ?? "This job no longer exists." };
  const { data: active, error: activeError } = await db.from("commands").select("id")
    .eq("kind", "draft_job").eq("payload->>mode", "chat").eq("payload->>job_id", jobId)
    .eq("created_by", user.id).in("status", ["queued", "running"]).limit(1);
  if (activeError) return { ok: false as const, error: activeError.message };
  if (active?.length) return { ok: false as const, error: "Wait for the current reply before sending another message." };
  const { error } = await db.from("commands").insert({
    kind: "draft_job", created_by: user.id, payload: { mode: "chat", job_id: jobId, message: message.trim() },
  });
  return error ? { ok: false as const, error: error.message } : { ok: true as const };
}

export async function deleteJobChat(jobId: string) {
  const user = await requireAdmin();
  if (!UUID.test(jobId)) return { ok: false as const, error: "Unknown job." };
  const db = await createClient();
  const { error } = await db.from("commands").delete().eq("kind", "draft_job")
    .eq("payload->>mode", "chat").eq("payload->>job_id", jobId).eq("created_by", user.id);
  return error ? { ok: false as const, error: error.message } : { ok: true as const };
}
