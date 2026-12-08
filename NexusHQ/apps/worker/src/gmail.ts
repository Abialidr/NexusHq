// Gmail watcher: polls the connected Gmail account (read-only OAuth, set up in the admin) for Upwork emails and turns
// the ones that name a job into a priority link-check draft (draft_job + job_url = the fast lane). Every handled message
// is recorded in public.email_events through enqueue_email_job(), so a message is never queued twice.
import { parseUpworkJobLink } from "@nexushq/shared";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSecret } from "./secrets.ts";

export const GMAIL_POLL_MS = 90_000;
const QUERY = "from:upwork.com newer_than:1d";
const MAX_PER_POLL = 20;

let access: { token: string; expires: number } | null = null;

async function accessToken(): Promise<string | null> {
  const id = getSecret("gmail_client_id"), secret = getSecret("gmail_client_secret"), refresh = getSecret("gmail_refresh_token");
  if (!id || !secret || !refresh) return null; // Gmail not connected yet
  if (access && access.expires > Date.now() + 60_000) return access.token;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Gmail token refresh failed (${res.status}): reconnect Gmail in the admin. ${(await res.text()).slice(0, 150)}`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  access = { token: j.access_token, expires: Date.now() + j.expires_in * 1000 };
  return access.token;
}

async function gmail<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Gmail API ${res.status}: ${(await res.text()).slice(0, 150)}`);
  return (await res.json()) as T;
}

interface Part { mimeType?: string; body?: { data?: string }; parts?: Part[] }
interface Message { id: string; snippet?: string; payload?: Part & { headers?: { name: string; value: string }[] } }

function bodyText(p: Part | undefined): string {
  if (!p) return "";
  const own = p.body?.data ? Buffer.from(p.body.data, "base64url").toString("utf8") : "";
  return own + (p.parts ?? []).map(bodyText).join("\n");
}

// Upwork job links in an email: direct (/jobs/~0123…) or wrapped in a tracking redirect.
export function findJobLink(text: string): { id: string; url: string } | null {
  const urls = text.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
  for (const raw of urls) {
    const candidates = [raw.replace(/&amp;/g, "&")];
    try { for (const v of new URL(candidates[0]).searchParams.values()) candidates.push(v); } catch { /* not a URL */ }
    for (const c of candidates) {
      const link = parseUpworkJobLink(c);
      if (link) return link;
    }
  }
  const bare = text.match(/(~0\d{6,30})/);
  return bare ? parseUpworkJobLink(`https://www.upwork.com/jobs/${bare[1]}/`) : null;
}

export function classify(subject: string): "invitation" | "job_alert" | "other" {
  const s = subject.toLowerCase();
  if (/invit/.test(s)) return "invitation";
  if (/new job|job match|jobs? (for|matching)|recommended|alert|posted a job/.test(s)) return "job_alert";
  return "other";
}

// One poll. Returns how many new jobs were queued. Throws on auth/API errors so the caller can back off.
export async function pollGmail(supabase: SupabaseClient): Promise<number> {
  const token = await accessToken();
  if (!token) return 0;
  const list = await gmail<{ messages?: { id: string }[] }>(token, `messages?q=${encodeURIComponent(QUERY)}&maxResults=${MAX_PER_POLL}`);
  let queued = 0;
  for (const { id } of list.messages ?? []) {
    const { data: seen } = await supabase.from("email_events").select("id").eq("gmail_message_id", id).maybeSingle();
    if (seen) continue;
    const msg = await gmail<Message>(token, `messages/${id}?format=full`);
    const subject = msg.payload?.headers?.find((h) => h.name.toLowerCase() === "subject")?.value ?? "";
    const kind = classify(subject);
    // Only invitations and job alerts become drafts; everything else is just recorded so it is not re-read.
    const link = kind === "other" ? null : findJobLink(`${bodyText(msg.payload)}\n${msg.snippet ?? ""}`);
    const { data, error } = await supabase.rpc("enqueue_email_job", {
      p_message_id: id, p_kind: kind, p_subject: subject, p_job_url: link?.url ?? null, p_job_id: link?.id ?? null,
    });
    if (error) throw new Error(`enqueue_email_job: ${error.message}`);
    if (data) queued++;
  }
  return queued;
}
