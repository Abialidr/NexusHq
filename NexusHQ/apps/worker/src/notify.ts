// Draft alerts. notify() sends a Telegram message through the bot configured in the admin (AI agents -> API keys ->
// Telegram alerts). It never throws: a broken bot must not fail the draft that triggered it. New channels (web push, …)
// are added to CHANNELS and every caller gets them for free.
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSecret } from "./secrets.ts";

export type Button = [label: string, data: string];
type Channel = (text: string, buttons?: Button[], silent?: boolean) => Promise<void>;

// Messages are Telegram HTML (<b>, <a>, <pre>); callers escape their own text with esc(). If Telegram rejects the markup
// the message is resent as plain text so an alert is never lost to a formatting problem.
const telegram: Channel = async (text, buttons, silent) => {
  const token = getSecret("telegram_bot_token");
  const chatId = getSecret("telegram_chat_id");
  if (!token || !chatId) return; // not configured: silently skip
  const reply_markup = buttons?.length ? { inline_keyboard: [buttons.map(([t, d]) => ({ text: t, callback_data: d }))] } : undefined;
  const send = (body: string, html: boolean) => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: body.slice(0, 4096), disable_web_page_preview: true, disable_notification: silent === true, reply_markup, ...(html ? { parse_mode: "HTML" } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  let res = await send(text, true);
  if (res.status === 400) res = await send(unesc(text.replace(/<[^>]+>/g, "")), false);
  if (!res.ok) throw new Error(`Telegram ${res.status}: ${(await res.text()).slice(0, 200)}`);
};

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const CHANNELS: { name: string; send: Channel }[] = [{ name: "telegram", send: telegram }];

// silent = deliver without a phone notification (used for the follow-up parts of one alert).
export async function notify(text: string, buttons?: Button[], silent?: boolean): Promise<void> {
  for (const c of CHANNELS) {
    try { await c.send(text, buttons, silent); } catch (e) { console.log(`notify(${c.name}) failed: ${(e as Error).message}`); }
  }
}

export interface DraftAlert {
  title: string;
  url?: string;
  diamond?: number;   // hire-chance score when the job is DIAMOND: replaces the GOLD header
  source?: string;    // where the job came from, e.g. "Upwork email", "Pasted link", "Job radar", "Upwork invitation"
  bid?: string;       // e.g. "$45/hr"
  bidReason?: string;
  verdict?: string;   // e.g. "Good bet (fit 82, win chance 40%)"
  why?: string;       // the judge's one-line reason
  priority?: boolean; // triggered by an Upwork email
  coverLetter?: string;
  answers?: { question: string; answer: string }[];
  highlights?: string[];
  notes?: string;
  jobId?: string;     // jobs row id: when set, the last message carries "I will bid" / "Skip" buttons
  tier?: number;      // 1-4 (TIER_LABELS)
  brief?: string;     // what the job is and what the work would be, in 2-3 sentences
  estHours?: number;  // estimated hours of work
  picks?: { name: string; why: string }[]; // portfolio projects to attach
}

const TIER_TEXT: Record<number, string> = {
  1: "🟦 Tier 1 · credible client, big project",
  2: "🟩 Tier 2 · credible client, small project",
  3: "🟨 Tier 3 · new client, big project",
  4: "🟧 Tier 4 · new client, small project",
};

// Splits long text on paragraph/line boundaries so every Telegram message stays under its 4096-character limit.
function chunk(text: string, max = 2800): string[] {
  const out: string[] = [];
  let cur = "";
  for (const para of text.split(/\n/)) {
    if (cur && cur.length + para.length + 1 > max) { out.push(cur); cur = ""; }
    let rest = para;
    while (rest.length > max) { out.push(rest.slice(0, max)); rest = rest.slice(max); }
    cur = cur ? `${cur}\n${rest}` : rest;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// One alert = a header (what/where from/verdict/bid/links) + the cover letter + the screening answers, each in a <pre>
// block so a single tap copies it straight into Upwork.
export function notifyDraft(a: DraftAlert): Promise<void> {
  const admin = process.env.NEXUSHQ_ADMIN_URL?.replace(/\/$/, "");
  const jobId = a.url?.match(/~\d+/)?.[0];
  // GOLD = founder + real spend + coverable time zone; the judge starts its reason with "GOLD:".
  const gold = /(^|\s)GOLD:/i.test(a.why ?? "");
  const head = [
    a.diamond != null ? `💎💎💎 <b>DIAMOND — hire chance ${a.diamond}/100</b> 💎💎💎` : gold ? "🥇🥇🥇 <b>GOLD JOB</b> 🥇🥇🥇\n🟨🟨🟨🟨🟨🟨🟨🟨🟨🟨" : "",
    `${a.priority ? "🔥 <b>PRIORITY</b>" : "✍️ <b>Draft ready</b>"}${a.source ? ` · ${esc(a.source)}` : ""}`,
    `<b>${esc(a.title || "Untitled job")}</b>`,
    a.tier && TIER_TEXT[a.tier] ? TIER_TEXT[a.tier]! : "",
    a.brief ? `📋 <b>What it is:</b> ${esc(a.brief)}` : "",
    a.estHours && a.estHours > 0 ? `⏱ About ${Math.round(a.estHours * 10) / 10} h of work` : "",
    a.verdict ? `✅ ${esc(a.verdict)}` : "",
    a.why ? `💡 ${esc(a.why)}` : "",
    a.bid ? `💰 Bid: <b>${esc(a.bid)}</b>${a.bidReason ? ` — ${esc(a.bidReason)}` : ""}` : "",
    a.notes ? `📝 ${esc(a.notes)}` : "",
    a.url ? `🔗 <a href="${esc(a.url)}">Open job</a>` : "",
    jobId ? `🚀 <a href="https://www.upwork.com/nx/proposals/job/${jobId}/apply/">Apply on Upwork</a>` : "",
    admin ? `🖥 <a href="${esc(admin)}/jobs">Review in admin</a>` : "",
  ].filter(Boolean).join("\n");
  const parts = [head];
  if (a.coverLetter?.trim()) {
    const pieces = chunk(a.coverLetter.trim());
    pieces.forEach((p, i) => parts.push(`<b>Cover letter${pieces.length > 1 ? ` (${i + 1}/${pieces.length})` : ""}</b> — tap to copy\n<pre>${esc(p)}</pre>`));
  }
  const answers = (a.answers ?? []).filter((x) => x.answer?.trim());
  if (answers.length) {
    let cur = "<b>Screening answers</b>";
    for (const x of answers) {
      const block = `\n\n<b>Q:</b> ${esc(x.question)}\n<pre>${esc(x.answer.slice(0, 1500))}</pre>`;
      if (cur.length + block.length > 3500) { parts.push(cur); cur = ""; }
      cur += block;
    }
    parts.push(cur);
  }
  if (a.picks?.length) parts.push(`<b>Attach these 4 portfolio projects</b>\n${a.picks.slice(0, 4).map((p, i) => `${i + 1}. <b>${esc(p.name)}</b> — ${esc(p.why)}`).join("\n").slice(0, 3500)}`);
  if (a.highlights?.length) parts.push(`<b>Resume highlights</b>\n${a.highlights.map((h) => `• ${esc(h)}`).join("\n").slice(0, 3500)}`);
  const buttons: Button[] | undefined = a.jobId ? [["✅ I will bid", `bid:${a.jobId}`], ["⏭ Skip", `skip:${a.jobId}`]] : undefined;
  // Pack the sections into as few messages as Telegram's 4096-char limit allows; each <pre> block stays tap-to-copy.
  // Only the first message pings the phone, so one job = one notification however many parts it needs.
  const msgs: string[] = [];
  for (const p of parts) {
    const last = msgs.length ? msgs[msgs.length - 1]! : null;
    if (last !== null && last.length + p.length + 2 <= 4000) msgs[msgs.length - 1] = `${last}\n\n${p}`;
    else msgs.push(p);
  }
  return (async () => { for (let i = 0; i < msgs.length; i++) await notify(msgs[i]!, i === msgs.length - 1 ? buttons : undefined, i > 0); })();
}

// ---- Button taps (Telegram long polling) -------------------------------------------------------------------------
// "I will bid" / "Skip" set the job's stage exactly like the admin's buttons; "Undo" puts it back on the shortlist.
// Only taps from your own chat count. Runs as a worker loop; no webhook or public URL needed.
let updateOffset = 0;
const STAGE_FOR: Record<string, { stage: "bid" | "skipped" | "shortlisted"; done: string }> = {
  bid: { stage: "bid", done: "✅ Marked as bid" },
  skip: { stage: "skipped", done: "⏭ Skipped" },
  undo: { stage: "shortlisted", done: "↩ Back on the shortlist" },
};

// One long-poll round. Resolves false when Telegram is not configured (caller should wait before retrying).
export async function pollTelegramButtons(supabase: SupabaseClient): Promise<boolean> {
  const token = getSecret("telegram_bot_token");
  const chatId = getSecret("telegram_chat_id");
  if (!token || !chatId) return false;
  const api = (method: string, body: unknown, timeout = 10_000) => fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
  const res = await api("getUpdates", { offset: updateOffset, timeout: 25, allowed_updates: ["callback_query"] }, 35_000);
  if (!res.ok) throw new Error(`Telegram getUpdates ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const updates = ((await res.json()) as { result?: { update_id: number; callback_query?: {
    id: string; data?: string; message?: { message_id: number; chat: { id: number | string } } } }[] }).result ?? [];
  for (const u of updates) {
    updateOffset = u.update_id + 1;
    const cb = u.callback_query;
    if (!cb) continue;
    const answer = (text: string) => api("answerCallbackQuery", { callback_query_id: cb.id, text }).catch(() => undefined);
    if (String(cb.message?.chat.id) !== String(chatId)) { await answer("Not allowed"); continue; }
    const m = /^(bid|skip|undo):([0-9a-f-]{36})$/.exec(cb.data ?? "");
    if (!m) { await answer("Unknown action"); continue; }
    const { stage, done } = STAGE_FOR[m[1]!]!;
    const { data, error } = await supabase.from("jobs").update({ stage }).eq("id", m[2]!).select("id");
    if (error || !data?.length) { await answer(error ? "Failed, try the admin" : "Job not found"); continue; }
    await answer(done);
    // swap the buttons for the result (plus Undo) so a second tap can't be confused with the first
    const buttons = m[1] === "undo"
      ? [["✅ I will bid", `bid:${m[2]}`], ["⏭ Skip", `skip:${m[2]}`]]
      : [[done, `${m[1]}:${m[2]}`], ["↩ Undo", `undo:${m[2]}`]];
    await api("editMessageReplyMarkup", {
      chat_id: chatId, message_id: cb.message!.message_id,
      reply_markup: { inline_keyboard: [buttons.map(([t, d]) => ({ text: t, callback_data: d }))] },
    }).catch(() => undefined);
  }
  return true;
}
