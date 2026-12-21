// Roadmap I + J: your Upwork activity in the admin, and the only Upwork writes the worker ever makes.
//   syncUpwork    "Check Upwork" (Upwork inbox agent, read-only tools): proposals, invites, offers, contracts and the
//                 dashboard with a brief; message rooms with a summary and a reply draft for the ones waiting on you.
//   profileSync   (Profile sync agent, read-only tools): reads your Upwork profile, compares it with the admin profile
//                 and stores proposed updates as draft upwork_actions. Nothing is sent.
//   previewAction you pressed "Preview on Upwork": update_profile creates a preview on Upwork. Changes nothing.
//   confirmAction you pressed Confirm: confirm_preview runs exactly the stored preview, or send_message sends your reply.
// Each write call allows exactly one write tool (UPWORK_CONFIRMED_TOOLS) and every other write tool stays denied.
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  PROFILE_ACTIONS, ROOM_RETENTION_DAYS, UPWORK_ACTIVITY_TOOLS, UPWORK_WRITE_TOOLS, checkProfileParams, isInviteDuration, isProfileAction, istDay,
  type AgentConfig, type AgentId, type UpworkAction, type UpworkMessage,
} from "@nexushq/shared";
import { loadAgentConfigs, runAgent } from "./agents.ts";
import { recordBalance } from "./connects.ts";
import type { Schema } from "./json.ts";
import { notifyDraft } from "./notify.ts";
import { PROPOSAL_VOICE, TOOLS_ONLY, UNTRUSTED, loadProfileBrief, obj, str, strs, bool, withRules } from "./pipeline.ts";

// The agent's settings with Upwork tools: the read-only activity set, plus at most one confirmed write tool.
async function upworkCfg(supabase: SupabaseClient, agent: AgentId, write?: (typeof UPWORK_WRITE_TOOLS)[number]): Promise<AgentConfig> {
  const cfg = (await loadAgentConfigs(supabase)).find((c) => c.agent === agent);
  if (!cfg) throw new Error(`No settings for the ${agent} agent. Pick a provider in AI agents.`);
  if (cfg.provider === "codex_cli") throw new Error("Codex can't use Upwork tools. Pick Claude Code or Antigravity for this agent.");
  // agy's tool permissions are permanent allow rules in its settings file, so a write tool given to agy once would stay
  // callable in every later agy run (Search included). Claude Code's --allowedTools lasts for one call only.
  if (write && cfg.provider !== "claude_cli") throw new Error("Upwork changes run through Claude Code only. Set the Upwork inbox agent to Claude Code.");
  const allow = write ? ["list_accounts", "get_messages", write] : [...UPWORK_ACTIVITY_TOOLS];
  return { ...cfg, fallback: null, mcp: { server: "upwork", allow, deny: UPWORK_WRITE_TOOLS.filter((t) => t !== write) } };
}

const arr = (items: Schema): Schema => ({ type: "array", items });

// ---------------------------------------------------------------------------------------------------------
// I1 + J2: activity (proposals, invites, offers, contracts, dashboard) with a brief
// ---------------------------------------------------------------------------------------------------------

const ACTIVITY_SCHEMA = obj({
  org_uid: str,
  brief: str,
  dashboard: str,
  connects_balance: { type: "number" },
  proposals: arr(obj({ id: str, job_id: str, job_title: str, status_label: str, created: str, viewed_by_client: bool, bid: str })),
  invitations: arr(obj({ id: str, job_id: str, job_title: str, client: str, created: str, note: str })),
  offers: arr(obj({ id: str, title: str, client: str, status: str, terms: str })),
  contracts: arr(obj({ id: str, title: str, client: str, status: str, started: str })),
});
type Activity = {
  org_uid: string; brief: string; dashboard: string; connects_balance: number;
  proposals: unknown[]; invitations: unknown[]; offers: unknown[]; contracts: unknown[];
};

function activityPrompt() {
  return `You are the Upwork inbox agent of a freelancer's assistant. Use only the Upwork tools available to you; they are
read-only. ${TOOLS_ONLY}
1. Call list_accounts and use the org_uid of the Freelancer account.
2. Call get_freelancer_dashboard (action "check").
3. Call list_freelancer_proposals action "list" for EVERY proposal you submitted (all statuses: active/submitted,
   viewed, interviewing, accepted, declined, archived; page through or repeat per status, up to 100 in all), and action
   "invitations" (status pending, limit 10). For each proposal return job_id = the job's ciphertext id starting with "~"
   (e.g. "~021234567890123456"), as in the job's URL; "" if not shown.
4. Call list_offers action "list_mine", and list_contracts (call get_tool_help for list_contracts first if unsure) for active contracts.
Return what you found in the schema ("" for unknown text, -1 for an unknown number, empty lists when there is nothing).
- dashboard: 2-4 short lines of what the dashboard shows (new invites, offers, messages, contract updates).
- brief: 3-6 short lines telling the freelancer what needs their attention first (invites to answer, offers, clients waiting,
  proposals the client viewed). Plain sentences, most urgent first.
${UNTRUSTED}`;
}

// ---------------------------------------------------------------------------------------------------------
// I1 + J1: message rooms, summaries and reply drafts
// ---------------------------------------------------------------------------------------------------------

const ROOMS_SCHEMA = obj({
  rooms: arr(obj({
    room_id: str, title: str, other_party: str, context: str, last_message_at: str, awaiting_reply_from: str, unread: bool,
    messages: arr(obj({ from: str, from_self: bool, at: str, text: str })),
    summary: str, reply_draft: str,
  })),
});
type RoomOut = {
  room_id: string; title: string; other_party: string; context: string; last_message_at: string; awaiting_reply_from: string;
  unread: boolean; messages: UpworkMessage[]; summary: string; reply_draft: string;
};

function roomsPrompt(profile: string, orgUid: string) {
  return `You are the Upwork inbox agent of a freelancer's assistant. Use only the Upwork tools available to you; they are
read-only and you cannot send anything. ${TOOLS_ONLY}
With org_uid "${orgUid}":
1. Call get_messages action "list_rooms" (limit 15).
2. For every room, call get_messages action "list_messages" (limit 15) and keep those messages, oldest first, text cut to
   1500 characters each.
For each room return: room_id, title, other_party (the client's name), context (e.g. "Proposal: <job title>" or
"Contract: <title>", "" if unknown), last_message_at (ISO time), awaiting_reply_from ("you", "them" or ""), unread, messages,
- summary: one or two sentences: what the conversation is about and what the client wants now.
- reply_draft: only when awaiting_reply_from is "you": a reply the freelancer could send, in first person, friendly and
  specific, using ONLY facts from the profile below (never promise dates, prices or work the freelancer hasn't stated).
  "" when no reply is needed.
${UNTRUSTED}

${profile}`;
}

export async function syncUpwork(supabase: SupabaseClient) {
  const cfg = await upworkCfg(supabase, "inbox");
  const profile = await loadProfileBrief(supabase);
  const a = (await runAgent<Activity>(cfg, withRules(activityPrompt(), cfg), ACTIVITY_SCHEMA)).data;
  if (!a.org_uid) throw new Error("Upwork returned no account (is Upwork connected for the Upwork inbox agent's CLI?)");
  const now = new Date().toISOString();
  const snap = (kind: string, data: unknown, brief = "") => ({ kind, data, brief, fetched_at: now });
  const { error: sErr } = await supabase.from("upwork_snapshots").upsert([
    snap("dashboard", { org_uid: a.org_uid, text: a.dashboard, connects_balance: a.connects_balance }, a.brief),
    snap("proposals", a.proposals), snap("invitations", a.invitations), snap("offers", a.offers), snap("contracts", a.contracts),
  ]);
  if (sErr) throw new Error(`Saving Upwork activity failed: ${sErr.message}`);
  await recordBalance(supabase, a.connects_balance, "sync");
  const bids = await recordProposalsAsBids(supabase, a.proposals as Proposal[]);

  const r = (await runAgent<{ rooms: RoomOut[] }>(cfg, withRules(roomsPrompt(profile, a.org_uid), cfg), ROOMS_SCHEMA)).data;
  // Keep a reply you were editing when the conversation hasn't moved since.
  const { data: old } = await supabase.from("upwork_rooms").select("room_id, last_message_at, reply_draft");
  const prev = new Map(((old ?? []) as { room_id: string; last_message_at: string | null; reply_draft: string }[]).map((x) => [x.room_id, x]));
  const rows = r.rooms.filter((x) => x.room_id).map((x) => {
    const at = Date.parse(x.last_message_at) ? new Date(x.last_message_at).toISOString() : null;
    const p = prev.get(x.room_id);
    const keep = p && p.reply_draft && p.last_message_at === at;
    return {
      room_id: x.room_id, title: x.title, other_party: x.other_party, context: x.context, last_message_at: at,
      awaiting_reply_from: ["you", "them"].includes(x.awaiting_reply_from) ? x.awaiting_reply_from : "",
      unread: x.unread, messages: x.messages.slice(-15), summary: x.summary,
      reply_draft: keep ? p.reply_draft : x.reply_draft, synced_at: now,
    };
  });
  if (rows.length) {
    const { error } = await supabase.from("upwork_rooms").upsert(rows);
    if (error) throw new Error(`Saving messages failed: ${error.message}`);
  }
  const cutoff = new Date(Date.now() - ROOM_RETENTION_DAYS * 86_400_000).toISOString();
  await supabase.from("upwork_rooms").delete().lt("synced_at", cutoff);
  return { rooms: rows.length, waiting_on_you: rows.filter((x) => x.awaiting_reply_from === "you").length, proposals: a.proposals.length, invitations: a.invitations.length, ...bids };
}

type Proposal = { id: string; job_id: string; job_title: string; status_label: string; created: string; bid: string; viewed_by_client?: boolean };

// Every proposal you sent on Upwork becomes a "bid" job, so the scout's lessons (get_lessons) and the Job radar know
// exactly what you already bid on, including bids placed straight on Upwork. Existing jobs are moved to "bid";
// unknown ones are added. A job you skipped stays skipped only if you never proposed on it.
async function recordProposalsAsBids(supabase: SupabaseClient, proposals: Proposal[]) {
  const ids = [...new Set(proposals.map((p) => (p.job_id ?? "").trim()).filter((id) => /^~\d{6,30}$/.test(id)))];
  if (!ids.length) return { bids_marked: 0, bids_added: 0 };
  const { data: existing, error } = await supabase.from("jobs").select("upwork_id, stage").in("upwork_id", ids);
  if (error) throw new Error(`Reading jobs failed: ${error.message}`);
  const have = new Map(((existing ?? []) as { upwork_id: string; stage: string }[]).map((j) => [j.upwork_id, j.stage]));
  const toMark = ids.filter((id) => have.has(id) && have.get(id) !== "bid");
  if (toMark.length) {
    const { error: e } = await supabase.from("jobs").update({ stage: "bid", reason: "Proposal sent on Upwork" }).in("upwork_id", toMark);
    if (e) throw new Error(`Marking bids failed: ${e.message}`);
  }
  const byId = new Map(proposals.map((p) => [(p.job_id ?? "").trim(), p]));
  const toAdd = ids.filter((id) => !have.has(id)).map((id) => {
    const p = byId.get(id)!;
    const url = `https://www.upwork.com/jobs/${id}/`;
    return { upwork_id: id, title: p.job_title || "Upwork proposal", url, stage: "bid",
      reason: `Proposal sent on Upwork${p.status_label ? ` (${p.status_label})` : ""}${p.bid ? `, bid ${p.bid}` : ""}`,
      summary: { id, title: p.job_title || "Upwork proposal", url, found_by: "Your Upwork proposals" } };
  });
  if (toAdd.length) {
    const { error: e } = await supabase.from("jobs").upsert(toAdd, { onConflict: "upwork_id", ignoreDuplicates: true });
    if (e) throw new Error(`Adding bids failed: ${e.message}`);
  }
  const outcomes_updated = await syncProposalOutcomes(supabase, ids, byId);
  return { bids_marked: toMark.length, bids_added: toAdd.length, outcomes_updated };
}

// Outcome order: a synced status only ever moves a bid's outcome forward, so manual entries are never downgraded.
const OUTCOME_RANK: Record<string, number> = { unknown: 0, unviewed: 1, viewed: 2, replied: 3, interview: 4, hired: 5 };

function syncedOutcome(p: Proposal): string {
  const label = (p.status_label ?? "").toLowerCase();
  if (/hired|accepted|offer|contract/.test(label)) return "hired";
  if (/interview/.test(label)) return "interview";
  if (p.viewed_by_client || /viewed/.test(label)) return "viewed";
  return "unviewed";
}

// Copies the synced Upwork proposal status (viewed by client, interviewing, hired) into the matching radar job's
// summary.outcome, matched by Upwork job id so a proposal is never counted as two bids. Connects spent per proposal
// isn't in Upwork's data, so base/boost stay as recorded by hand (null = unknown).
async function syncProposalOutcomes(supabase: SupabaseClient, ids: string[], byId: Map<string, Proposal>) {
  const { data } = await supabase.from("jobs").select("id, upwork_id, summary").in("upwork_id", ids).eq("stage", "bid");
  let updated = 0;
  for (const row of (data ?? []) as { id: string; upwork_id: string; summary: Record<string, unknown> | null }[]) {
    const p = byId.get(row.upwork_id);
    if (!p) continue;
    const summary = row.summary ?? {};
    const old = (summary.outcome ?? null) as Record<string, unknown> | null;
    const next = syncedOutcome(p);
    const created = Date.parse(p.created);
    const submittedOn = Number.isFinite(created) ? istDay(created) : null;
    const upgrade = (OUTCOME_RANK[next] ?? 0) > (OUTCOME_RANK[String(old?.status ?? "unknown")] ?? 0);
    if (!upgrade && (old?.submitted_on || !submittedOn)) continue;
    const outcome = {
      status: "unknown", base: null, boost: null, contractValue: null, age: null, proposals: null, opener_style: "unknown",
      ...old, ...(upgrade ? { status: next } : {}), submitted_on: old?.submitted_on ?? submittedOn,
      synced_at: new Date().toISOString(), recorded_at: old?.recorded_at ?? new Date().toISOString(),
    };
    const { error } = await supabase.from("jobs").update({ summary: { ...summary, outcome } }).eq("id", row.id);
    if (!error) updated++;
  }
  return updated;
}

// ---------------------------------------------------------------------------------------------------------
// I2 + J3: profile sync (read Upwork profile, compare, propose)
// ---------------------------------------------------------------------------------------------------------

const PROFILE_SCHEMA = obj({
  upwork: obj({
    title: str, overview: str, skills: strs, availability: str, hourly_rate: str,
    employment: arr(obj({ company: str, title: str, period: str })),
    education: arr(obj({ institution: str, degree: str, period: str })),
  }),
  proposals: arr(obj({
    action: { type: "string", enum: Object.keys(PROFILE_ACTIONS) }, text: str, skills: strs, capacity: str, current: str, reason: str,
  })),
  manual: strs,
});
type ProfileOut = {
  upwork: Record<string, unknown>;
  proposals: { action: string; text: string; skills: string[]; capacity: string; current: string; reason: string }[];
  manual: string[];
};

function profilePrompt(profile: string) {
  return `You are the Profile sync agent of a freelancer's assistant. Use only the Upwork tools available to you; they are
read-only. ${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid), then get_profile action "get" (no profile_key: the freelancer's own profile).
2. Return the Upwork profile as it is now in "upwork".
3. Compare it with the freelancer's own profile below (their website/admin data, the source of truth) and propose updates
   where Upwork is missing something, out of date or clearly weaker. At most one proposal per action:
   - update_title: "text" = new title, max 70 characters.
   - update_overview: "text" = new overview, max 5000 characters, first person, plain text, built ONLY from the profile below.
   - set_skills: "skills" = the COMPLETE new skill list (max 20, Upwork skill names), keeping current skills that still fit.
   - update_availability: "capacity" = one of fullTime, partTime, lessThen, notSure, none, matching the profile's availability.
   Leave unused fields "" / []. "current" = what Upwork has now for that field (skills comma-separated). "reason" = one
   sentence. Propose nothing if Upwork already matches well. Never invent facts.
4. "manual": short notes for differences only fixable on upwork.com (employment, education, portfolio, rate).
${UNTRUSTED}

${profile}`;
}

export async function profileSync(supabase: SupabaseClient) {
  const cfg = await upworkCfg(supabase, "profile");
  const profile = await loadProfileBrief(supabase);
  const out = (await runAgent<ProfileOut>(cfg, withRules(profilePrompt(profile), cfg), PROFILE_SCHEMA)).data;
  const { error: sErr } = await supabase.from("upwork_snapshots").upsert({
    kind: "profile", data: { ...out.upwork, manual: out.manual }, brief: out.manual.join("\n"), fetched_at: new Date().toISOString(),
  });
  if (sErr) throw new Error(`Saving the Upwork profile failed: ${sErr.message}`);
  // New proposals replace earlier ones you haven't acted on.
  await supabase.from("upwork_actions").update({ status: "cancelled" }).eq("kind", "profile_update").eq("status", "draft");
  const rows = [];
  for (const p of out.proposals) {
    if (!isProfileAction(p.action)) continue;
    const key = PROFILE_ACTIONS[p.action].param;
    const value = p.action === "set_skills" ? p.skills.slice(0, 20) : p.action === "update_availability" ? p.capacity : p.text;
    const params = { [key]: value };
    if (checkProfileParams(p.action, params)) continue;
    rows.push({ kind: "profile_update", action: p.action, params, label: PROFILE_ACTIONS[p.action].label, reason: p.reason, current: p.current });
  }
  if (rows.length) {
    const { error } = await supabase.from("upwork_actions").insert(rows);
    if (error) throw new Error(`Saving the proposed updates failed: ${error.message}`);
  }
  return { proposed: rows.length, manual: out.manual.length };
}

// ---------------------------------------------------------------------------------------------------------
// I3: writes after your click
// ---------------------------------------------------------------------------------------------------------

// confirm_preview's type for each update_profile action (get_tool_help confirm_preview).
const CONFIRM_TYPE: Record<string, string> = {
  update_title: "profile_update_title", update_overview: "profile_update_overview",
  update_availability: "profile_update_availability", set_skills: "profile_set_skills",
};

async function loadAction(supabase: SupabaseClient, id: string): Promise<UpworkAction> {
  const { data, error } = await supabase.from("upwork_actions").select("*").eq("id", id).single();
  if (error || !data) throw new Error(`Update not found: ${error?.message ?? id}`);
  return data as UpworkAction;
}
const setAction = (supabase: SupabaseClient, id: string, patch: Record<string, unknown>) => supabase.from("upwork_actions").update(patch).eq("id", id);

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

const PREVIEW_SCHEMA = obj({ preview_id: str, params_sent: str, preview_text: str, warnings: strs });

// "Preview on Upwork": update_profile only creates a preview (Upwork keeps it server-side); nothing changes yet.
export async function previewAction(supabase: SupabaseClient, id: string) {
  const act = await loadAction(supabase, id);
  if (act.kind === "invitation" || act.kind === "proposal") return previewInvitation(supabase, act);
  if (act.kind !== "profile_update" || !isProfileAction(act.action)) throw new Error("Only profile updates and invitations have an Upwork preview.");
  if (!["draft", "preview_ready", "error"].includes(act.status)) throw new Error(`This update is ${act.status}.`);
  const bad = checkProfileParams(act.action, act.params);
  if (bad) throw new Error(bad);
  await setAction(supabase, id, { status: "previewing", error: null });
  try {
    const cfg = await upworkCfg(supabase, "inbox", "update_profile");
    const prompt = `You prepare a profile update PREVIEW on Upwork for a freelancer who asked for it in their admin panel.
${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call update_profile with action "${act.action}" and params EXACTLY ${JSON.stringify(act.params)} (no other changes).
   This only creates a preview; it does not change the profile. Do NOT call confirm_preview or anything else.
Return preview_id from the response, params_sent = the params object you passed as compact JSON, preview_text = what
the preview says will change (as returned), warnings = any rejected values or notes from Upwork.`;
    const r = (await runAgent<{ preview_id: string; params_sent: string; preview_text: string; warnings: string[] }>(cfg, prompt, PREVIEW_SCHEMA)).data;
    let sent: unknown = null;
    try { sent = JSON.parse(r.params_sent); } catch { /* checked below */ }
    if (!r.preview_id) throw new Error(`Upwork returned no preview. ${r.warnings.join(" ")}`.trim());
    if (!sameJson(sent, act.params)) throw new Error("The preview was made with different values than yours, so it was not kept. Try again.");
    await setAction(supabase, id, { status: "preview_ready", preview_id: r.preview_id, preview: { text: r.preview_text, warnings: r.warnings } });
    return { preview_id: r.preview_id };
  } catch (e) {
    await setAction(supabase, id, { status: "error", error: (e as Error).message.slice(0, 1000) });
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Invitations: draft a reply, preview accept / decline on Upwork, then Confirm (same flow as profile updates)
// ---------------------------------------------------------------------------------------------------------

type Invitation = { id?: string; job_id?: string; job_title?: string; client?: string; note?: string };
const INVITE_DRAFT_SCHEMA = obj({
  cover_letter: str, bid: str, notes: str, job_type: str, estimated_duration: str, payment_mode: str,
  answers: arr(obj({ question: str, answer: str })),
});
const INVITE_CONFIRM_TYPE: Record<string, string> = { accept: "proposal_accept_invitation", decline: "proposal_decline_invitation", create: "proposal" };

// "Draft reply" on an invitation: reads the invited job and writes a cover letter, a bid and answers to the screening
// questions from your profile. Read-only: it stores a draft action; nothing is sent or accepted.
export async function draftInvitation(supabase: SupabaseClient, invitationId: string) {
  const { data: snap } = await supabase.from("upwork_snapshots").select("data").eq("kind", "invitations").maybeSingle();
  const inv = ((snap?.data ?? []) as Invitation[]).find((x) => x.id === invitationId);
  if (!inv?.job_id) throw new Error("That invitation isn't in the last Upwork check. Press Check Upwork first.");
  const cfg = await upworkCfg(supabase, "inbox");
  const profile = await loadProfileBrief(supabase);
  const prompt = `You write a reply for a freelancer who was invited to a job on Upwork. Use only the Upwork tools available to you;
they are read-only. ${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call find_jobs action "get" with params {"id": "${inv.job_id}"}: read the description, budget and screening_questions.
3. Write the proposal the freelancer would submit when accepting the invitation (client: ${inv.client ?? ""}):
   - cover_letter: max 4500 characters, first person, specific to THIS job, built ONLY from the freelancer profile below
     (real projects and skills; never invent facts, clients or numbers). If client_feedback names a contact, greet them by name.
     Aim for 120-250 words. The client invited the freelancer, so be warm and direct.
     ${PROPOSAL_VOICE}
     The same voice rules apply to every screening answer: no disclaimers about missing experience.
     There is no before_sending field here: put anything the freelancer must do before sending (e.g. record the Loom) in notes.
     Include the Portfolio URL from the freelancer profile below exactly once, naturally near the end, as a link to relevant work.
   - bid: the hourly rate (e.g. "35") or fixed price as a plain number string, inside the job's budget when it has one; "" if unclear.
   - job_type: "fixed" or "hourly" (contractTerms.contractType of the job).
   - estimated_duration: ONLY for fixed-price jobs, the best fit for the scope, exactly one of less_than_1_month, 1_to_3_months,
     3_to_6_months, more_than_6_months (Upwork refuses to build the proposal without it). "" for hourly jobs.
   - payment_mode: ONLY for fixed-price jobs: "by_project" (use this unless the job clearly needs milestones). "" for hourly jobs.
   - answers: one entry per screening question, using the question text exactly; [] when there are none.
   - notes: one or two sentences for the freelancer (e.g. what to double-check, or why you would skip this job).
${UNTRUSTED}

${profile}`;
  const r = (await runAgent<{
    cover_letter: string; bid: string; notes: string; job_type: string; estimated_duration: string; payment_mode: string;
    answers: { question: string; answer: string }[];
  }>(cfg, withRules(prompt, cfg), INVITE_DRAFT_SCHEMA)).data;
  const fixed = r.job_type === "fixed";
  if (!r.cover_letter.trim()) throw new Error("The agent returned no cover letter. Try again.");
  // A new draft replaces an older unsent one for the same invitation.
  await supabase.from("upwork_actions").update({ status: "cancelled" })
    .eq("kind", "invitation").eq("params->>invitation_uid", invitationId).in("status", ["draft", "preview_ready", "error"]);
  const { error } = await supabase.from("upwork_actions").insert({
    kind: "invitation", action: "accept", label: inv.job_title || "Invitation", reason: r.notes, current: inv.note ?? "", status: "draft",
    params: { invitation_uid: invitationId, job_id: inv.job_id, client: inv.client ?? "", cover_letter: r.cover_letter.slice(0, 5000), bid: r.bid, answers: r.answers,
      job_type: fixed ? "fixed" : "hourly",
      estimated_duration: fixed && isInviteDuration(r.estimated_duration) ? r.estimated_duration : "",
      payment_mode: fixed ? "by_project" : "" },
  });
  if (error) throw new Error(`Saving the draft failed: ${error.message}`);
  void notifyDraft({ title: `Invitation reply: ${inv.job_title || "Invitation"}`, url: `https://www.upwork.com/jobs/${inv.job_id}/`, source: "Upwork invitation",
    bid: r.bid ? `$${r.bid}${fixed ? " fixed" : "/hr"}` : undefined, notes: r.notes, coverLetter: r.cover_letter, answers: r.answers });
  return { drafted: true, chars: r.cover_letter.length, answers: r.answers.length };
}

const PROPOSAL_PREP_SCHEMA = obj({
  job_reference: str, already_applied: bool, has_invitation: bool, bid: str, job_type: str, estimated_duration: str, payment_mode: str, notes: str,
  answers: arr(obj({ question: str, answer: str })),
});

// Job radar "Apply on Upwork": takes the job's saved cover letter and stages a proposal action (kind "proposal", action
// "create") with the screening answers and fixed-price terms Upwork needs. Read-only: nothing is previewed or submitted;
// that happens only after "Preview on Upwork" and Confirm in the Upwork inbox. Upwork has no saved drafts.
export async function prepareProposal(supabase: SupabaseClient, jobRowId: string) {
  const { data: job, error: jErr } = await supabase.from("jobs").select("upwork_id, title, draft, suggested_bid, summary").eq("id", jobRowId).single();
  if (jErr || !job) throw new Error(`Job not found: ${jErr?.message ?? jobRowId}`);
  const draft = job.draft as { cover_letter?: string; answers?: { question: string; answer: string }[]; bid?: { amount: number; unit: string } } | null;
  if (!draft?.cover_letter?.trim()) throw new Error("This job has no cover letter yet. Draft it first.");
  if (/\[record and paste your Loom link\]/i.test(draft.cover_letter))
    throw new Error("The client asked for a Loom: record it, paste the link into the cover letter, then apply.");
  const bidHint = (draft.bid?.amount ? draft.bid : job.suggested_bid) as { amount?: number; unit?: string } | null;
  const savedAnswers = (draft.answers ?? []).filter((a) => a.question && a.answer?.trim());
  const cfg = await upworkCfg(supabase, "inbox");
  const profile = await loadProfileBrief(supabase);
  const prompt = `You prepare the terms of an Upwork proposal for a freelancer. Use only the Upwork tools available to you; they are
read-only and you submit nothing. ${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call list_freelancer_proposals action "invitations" (status pending) and action "list": already_applied = true if a proposal
   for job ${job.upwork_id} exists (pending, active or declined); has_invitation = true if a pending invitation for it exists.
3. Call find_jobs action "get" with params {"id": "${job.upwork_id}"}. Return:
   - job_reference: the NUMERIC job id from the response (not the ~02… ciphertext).
   - job_type: "fixed" or "hourly". estimated_duration (fixed only): one of less_than_1_month, 1_to_3_months, 3_to_6_months,
     more_than_6_months; payment_mode (fixed only): "by_project". "" for hourly.
   - bid: a plain number string inside the job's budget${bidHint?.amount ? ` (the freelancer's suggested bid is ${bidHint.amount} per ${bidHint.unit ?? "hour"})` : ""}; "" if unclear.
   - answers: one entry for EVERY screening question the job has, question text exactly as Upwork has it. Where one of the
     already-written answers below matches the question, reuse it (fix the question text to match); answer any other question
     in first person from the profile and cover letter below (never invent facts); [] when the job has none.
   ${savedAnswers.length ? `\n## Answers already written by the Writer\n${JSON.stringify(savedAnswers)}\n` : ""}
   - notes: one sentence for the freelancer (what to double-check).
${UNTRUSTED}

## Cover letter already written for this job
${draft.cover_letter}

${profile}`;
  const r = (await runAgent<{
    job_reference: string; already_applied: boolean; has_invitation: boolean; bid: string; job_type: string; estimated_duration: string;
    payment_mode: string; notes: string; answers: { question: string; answer: string }[];
  }>(cfg, withRules(prompt, cfg), PROPOSAL_PREP_SCHEMA)).data;
  if (r.already_applied) throw new Error("You already have a proposal on this job (see Your recent proposals).");
  if (r.has_invitation) throw new Error("The client invited you to this job: answer it from Invitations instead.");
  if (!/^\d{6,30}$/.test(r.job_reference)) throw new Error("Upwork returned no numeric job id for this job. Try again.");
  const fixed = r.job_type === "fixed";
  await supabase.from("upwork_actions").update({ status: "cancelled" })
    .eq("kind", "proposal").eq("params->>job_reference", r.job_reference).in("status", ["draft", "preview_ready", "error"]);
  const { error } = await supabase.from("upwork_actions").insert({
    kind: "proposal", action: "create", label: job.title || "Job proposal", reason: r.notes, current: "", status: "draft",
    params: { job_reference: r.job_reference, job_id: jobRowId, cover_letter: draft.cover_letter.slice(0, 5000), bid: r.bid, answers: r.answers,
      job_type: fixed ? "fixed" : "hourly",
      estimated_duration: fixed && isInviteDuration(r.estimated_duration) ? r.estimated_duration : "",
      payment_mode: fixed ? "by_project" : "" },
  });
  if (error) throw new Error(`Saving the proposal failed: ${error.message}`);
  return { staged: true, answers: r.answers.length };
}

// The manage_proposals call for one invitation action. Decline sends no message (a message needs a canned reason id).
function inviteCall(act: UpworkAction) {
  const p = act.params, uid = String(p.invitation_uid ?? "");
  if (act.action === "decline") return { action: "decline_invitation", params: { invitation_uid: uid } as Record<string, unknown> };
  const bid = Number.parseFloat(String(p.bid ?? ""));
  const answers = Array.isArray(p.answers) ? (p.answers as { question: string; answer: string }[]).filter((a) => a.question && a.answer?.trim()) : [];
  // Fixed-price jobs: Upwork won't build a preview without estimated_duration and payment_mode.
  const fixed = isInviteDuration(p.estimated_duration);
  if (act.action === "create") {
    // A job proposal (not an invitation): charged_amount is required.
    return {
      action: "create",
      params: {
        job_reference: String(p.job_reference ?? ""), cover_letter: String(p.cover_letter ?? ""), charged_amount: Number.isFinite(bid) && bid > 0 ? bid : 0,
        ...(answers.length ? { answers } : {}),
        ...(fixed ? { estimated_duration: p.estimated_duration, payment_mode: "by_project" } : {}),
      } as Record<string, unknown>,
    };
  }
  return {
    action: "accept_invitation",
    params: {
      invitation_uid: uid, cover_letter: String(p.cover_letter ?? ""), ...(Number.isFinite(bid) && bid > 0 ? { bid } : {}), ...(answers.length ? { answers } : {}),
      ...(fixed ? { estimated_duration: p.estimated_duration, payment_mode: p.payment_mode === "by_milestone" ? "by_project" : String(p.payment_mode || "by_project") } : {}),
    } as Record<string, unknown>,
  };
}

async function previewInvitation(supabase: SupabaseClient, act: UpworkAction) {
  if (!["draft", "preview_ready", "error"].includes(act.status)) throw new Error(`This invitation reply is ${act.status}.`);
  const call = inviteCall(act);
  const idKey = act.action === "create" ? "job_reference" : "invitation_uid";
  if (!call.params[idKey]) throw new Error(act.action === "create" ? "Missing job id." : "Missing invitation id.");
  if (act.action !== "decline" && !String(call.params.cover_letter).trim()) throw new Error("Write a cover letter first.");
  if (act.action === "create" && !(Number(call.params.charged_amount) > 0)) throw new Error("Enter your bid (a number above 0) first.");
  await setAction(supabase, act.id, { status: "previewing", error: null });
  try {
    const cfg = await upworkCfg(supabase, "inbox", "manage_proposals");
    const prompt = `You prepare a PREVIEW for a freelancer who pressed the button in their admin panel.
${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call manage_proposals with action "${call.action}" and params EXACTLY ${JSON.stringify(call.params)} (no other changes).
   This only creates a preview; nothing is submitted or declined yet. Do NOT call confirm_preview or anything else. Do not
   attach files and do not boost: go on without them.
Return preview_id from the response, params_sent = the params object you passed as compact JSON, preview_text = what the
preview says will happen (include the Connects cost and balance when shown), warnings = any problems or notes from Upwork.`;
    const r = (await runAgent<{ preview_id: string; params_sent: string; preview_text: string; warnings: string[] }>(cfg, prompt, PREVIEW_SCHEMA)).data;
    let sent: Record<string, unknown> | null = null;
    try { sent = JSON.parse(r.params_sent); } catch { /* checked below */ }
    if (!r.preview_id) throw new Error(`Upwork returned no preview. ${r.warnings.join(" ")}`.trim());
    const sameLetter = act.action === "decline" || norm(String(sent?.cover_letter ?? "")) === norm(String(call.params.cover_letter));
    if (!sent || String(sent[idKey]) !== String(call.params[idKey]) || !sameLetter) throw new Error("The preview was made with different values than yours, so it was not kept. Try again.");
    await setAction(supabase, act.id, { status: "preview_ready", preview_id: r.preview_id, preview: { text: r.preview_text, warnings: r.warnings } });
    return { preview_id: r.preview_id };
  } catch (e) {
    await setAction(supabase, act.id, { status: "error", error: (e as Error).message.slice(0, 1000) });
    throw e;
  }
}

async function confirmInvitation(supabase: SupabaseClient, act: UpworkAction) {
  try {
    const type = INVITE_CONFIRM_TYPE[act.action];
    if (!act.preview_id || !type) throw new Error("Make a preview first.");
    const cfg = await upworkCfg(supabase, "inbox", "confirm_preview");
    const prompt = `The freelancer reviewed this Upwork preview in their admin panel and pressed Confirm, which is their explicit
approval. ${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call confirm_preview with action "confirm" and params {"type": "${type}", "preview_id": "${act.preview_id}"}.
   Call nothing else. Return ok = whether Upwork reported success, detail = Upwork's response in one or two sentences.`;
    const r = (await runAgent<{ ok: boolean; detail: string }>(cfg, prompt, CONFIRM_SCHEMA)).data;
    if (!r.ok) throw new Error(`Upwork didn't do it: ${r.detail}`);
    await setAction(supabase, act.id, { status: "done", result: r });
    if (act.kind === "proposal") {
      // Applied from the Job radar: mark that job as bid on (kept past the 30-day cleanup).
      const jobId = String(act.params.job_id ?? "");
      if (jobId) await supabase.from("jobs").update({ stage: "bid" }).eq("id", jobId);
      return r;
    }
    // The invitation is answered: drop it from the saved list until the next Check Upwork.
    const { data: snap } = await supabase.from("upwork_snapshots").select("data").eq("kind", "invitations").maybeSingle();
    if (Array.isArray(snap?.data)) {
      await supabase.from("upwork_snapshots").update({ data: (snap.data as Invitation[]).filter((x) => x.id !== act.params.invitation_uid) }).eq("kind", "invitations");
    }
    return r;
  } catch (e) {
    await setAction(supabase, act.id, { status: "error", error: (e as Error).message.slice(0, 1000) });
    throw e;
  }
}

const CONFIRM_SCHEMA = obj({ ok: bool, detail: str });
const SEND_SCHEMA = obj({ ok: bool, detail: str, newest_own_message: str });

// You pressed Confirm. Profile: confirm_preview runs the preview Upwork stored (it ignores any other params). Message:
// send_message sends your text, then the newest message you sent is read back and compared with it.
export async function confirmAction(supabase: SupabaseClient, id: string) {
  const act = await loadAction(supabase, id);
  if (act.status !== "confirming") throw new Error(`This update is ${act.status}; press Confirm in the admin first.`);
  if (act.kind === "invitation" || act.kind === "proposal") return confirmInvitation(supabase, act);
  try {
    if (act.kind === "profile_update") {
      if (!act.preview_id || !CONFIRM_TYPE[act.action]) throw new Error("Make a preview first.");
      const cfg = await upworkCfg(supabase, "inbox", "confirm_preview");
      const prompt = `The freelancer reviewed this Upwork preview in their admin panel and pressed Confirm, which is their explicit
approval. ${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call confirm_preview with action "confirm" and params {"type": "${CONFIRM_TYPE[act.action]}", "preview_id": "${act.preview_id}"}.
   Call nothing else. Return ok = whether Upwork reported success, detail = Upwork's response in one or two sentences.`;
      const r = (await runAgent<{ ok: boolean; detail: string }>(cfg, prompt, CONFIRM_SCHEMA)).data;
      if (!r.ok) throw new Error(`Upwork didn't apply it: ${r.detail}`);
      await setAction(supabase, id, { status: "done", result: r });
      return r;
    }
    const roomId = String(act.params.room_id ?? ""), text = String(act.params.message ?? "");
    if (!roomId || !text.trim()) throw new Error("Missing room or message.");
    const cfg = await upworkCfg(supabase, "inbox", "send_message");
    const prompt = `The freelancer wrote this reply in their admin panel and pressed Send, which is their explicit approval.
${TOOLS_ONLY}
1. Call list_accounts (Freelancer org_uid).
2. Call send_message with action "send" and params {"room_id": ${JSON.stringify(roomId)}, "message": <the text between the
   markers, exactly, character for character>}. Send it once. Do not edit, shorten or add anything.
3. Call get_messages action "list_messages" with that room_id and limit 3; newest_own_message = the text of the newest
   message with from_self true.
Return ok = whether the send succeeded, detail = one sentence.
<<<MESSAGE
${text}
MESSAGE>>>`;
    const r = (await runAgent<{ ok: boolean; detail: string; newest_own_message: string }>(cfg, prompt, SEND_SCHEMA)).data;
    if (!r.ok) throw new Error(`Upwork didn't send it: ${r.detail}`);
    const exact = norm(r.newest_own_message) === norm(text);
    await setAction(supabase, id, {
      status: exact ? "done" : "error", result: r,
      error: exact ? null : "Sent, but the text on Upwork differs from yours. Check the conversation on Upwork.",
    });
    if (exact) {
      // Show the sent reply in the saved thread right away (the saved messages only refresh on Check Upwork).
      const { data: room } = await supabase.from("upwork_rooms").select("messages").eq("room_id", roomId).maybeSingle();
      const now = new Date().toISOString();
      const messages = [...((room?.messages ?? []) as UpworkMessage[]), { from: "You", from_self: true, at: now, text }].slice(-15);
      await supabase.from("upwork_rooms").update({ reply_draft: "", awaiting_reply_from: "them", messages, last_message_at: now, unread: false }).eq("room_id", roomId);
    }
    return { ...r, exact };
  } catch (e) {
    await setAction(supabase, id, { status: "error", error: (e as Error).message.slice(0, 1000) });
    throw e;
  }
}
