"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Icon from "@/components/Icon";
import { useToast } from "@/components/ui";
import { setAgentSecret } from "@/app/actions";
import { COMING_LATER, EMAIL_GROUP, INTEGRATION_GROUPS, NOTIFY_GROUP, SECRETS, isModeEnabled } from "@nexushq/shared";

export interface SecretStatus { name: string; is_set: boolean; updated_at: string | null }

function ago(iso: string | null | undefined, now: number) {
  if (!iso) return "never";
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(0, s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

// Provider API keys and cloud credentials, stored encrypted in Supabase Vault. Write-only: the page only knows
// whether each is set; saving replaces, Clear removes. The worker fetches the values itself.
// Three separate cards share this component: "email" (Gmail watcher for Upwork emails), "notify" (Telegram draft alerts)
// and "cloud" (provider API keys). The first two are always on; cloud is greyed while only the CLI mode is enabled.
type CardKind = "email" | "notify" | "cloud";
const CARD_TITLE: Record<CardKind, string> = { email: "Email: Gmail watcher", notify: "Notifications: Telegram", cloud: "API keys & credentials" };
const CARD_BLURB: Record<CardKind, string> = {
  email: "Reads your Gmail (read-only) for Upwork invitation and job emails, then checks and drafts those jobs first. Stored encrypted in Supabase Vault.",
  notify: "Sends a Telegram message whenever a draft is made. Stored encrypted in Supabase Vault.",
  cloud: "Stored encrypted in Supabase Vault. Only the worker can read them back; this page only shows whether each is set.",
};
export default function SecretsCard({ secrets, now, kind }: { secrets: SecretStatus[]; now: number; kind: CardKind }) {
  const toast = useToast();
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const isSet = (n: string) => secrets.find((s) => s.name === n);
  const inCard = (g: string) => kind === "email" ? g === EMAIL_GROUP : kind === "notify" ? g === NOTIFY_GROUP : !INTEGRATION_GROUPS.includes(g);
  const visible = SECRETS.filter((s) => !s.hidden && inCard(s.group));
  const groups = [...new Set(visible.map((s) => s.group))];
  const enabled = kind !== "cloud" || isModeEnabled("cloud"); // cloud keys only matter for cloud APIs / API-key billing, both switched off for now
  const gmailOn = !!isSet("gmail_refresh_token")?.is_set;
  const clientReady = !!isSet("gmail_client_id")?.is_set && !!isSet("gmail_client_secret")?.is_set;

  const save = async (name: string, value: string, label: string) => {
    setBusy(name);
    const r = await setAgentSecret(name, value);
    setBusy("");
    if (!r.ok) return toast(r.error);
    setValues((v) => ({ ...v, [name]: "" }));
    toast(value ? `${label} saved` : `${label} cleared`);
    router.refresh();
  };

  return (
    <div className="card agent-card" data-disabled={!enabled || undefined}>
      <div className="card-head" style={{ flexWrap: "wrap" }}>
        <div>
          <b style={{ fontSize: 16 }}>{CARD_TITLE[kind]} {!enabled && <span className="chip draft plain">Coming later</span>}</b>
          <div className="faint" style={{ fontSize: 13 }}>{CARD_BLURB[kind]}</div>
        </div>
      </div>
      {!enabled && (
        <div className="card-pad" style={{ paddingBottom: 0 }}>
          <div className="notice" style={{ margin: 0 }}><Icon name="info" /><div>{COMING_LATER} The CLI tools use the logins on the worker machine, so no keys are needed.</div></div>
        </div>
      )}
      <fieldset disabled={!enabled} className="bare" onClick={enabled ? undefined : () => toast(COMING_LATER)}>
      <div className="card-pad" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {groups.map((g) => (
          <fieldset className="fieldset" key={g}><legend>{g}</legend>
            <ul className="secret-list">
              {visible.filter((s) => s.group === g).map((s) => {
                const st = isSet(s.name);
                const v = values[s.name] ?? "";
                return (
                  <li key={s.name}>
                    <label htmlFor={`sec-${s.name}`}>
                      <b>{s.label}</b>
                      {st?.is_set ? <span className="chip pub plain">Set{st.updated_at ? ` · ${ago(st.updated_at, now)}` : ""}</span> : <span className="chip hidden plain">Not set</span>}
                      {s.hint && <span className="hint">{s.hint}</span>}
                    </label>
                    <div className="row-flex" style={{ gap: 8 }}>
                      <input id={`sec-${s.name}`} className="input" type={s.secret ? "password" : "text"} autoComplete="off" spellCheck={false}
                        value={v} placeholder={st?.is_set ? (s.secret ? "•••••••• (enter a new value to replace)" : "Set — enter a new value to replace") : s.placeholder ?? ""}
                        onChange={(e) => setValues((x) => ({ ...x, [s.name]: e.target.value }))}
                        onKeyDown={(e) => { if (e.key === "Enter" && v.trim()) save(s.name, v, s.label); }} />
                      <button className="btn sm primary" disabled={!v.trim() || busy === s.name} onClick={() => save(s.name, v, s.label)}>Save</button>
                      {st?.is_set && <button className="btn sm ghost danger" disabled={busy === s.name} onClick={() => save(s.name, "", s.label)}>Clear</button>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        ))}
        {kind === "email" && (
          <div className="row-flex" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {gmailOn ? <span className="chip pub plain">Connected</span> : <span className="chip hidden plain">Not connected</span>}
            {clientReady
              ? <a className="btn sm primary" href="/api/gmail/connect">{gmailOn ? "Reconnect Gmail" : "Connect Gmail"}</a>
              : <button className="btn sm primary" disabled>Save client ID and secret first</button>}
            {gmailOn && <button className="btn sm ghost danger" disabled={busy === "gmail_refresh_token"} onClick={() => save("gmail_refresh_token", "", "Gmail connection")}>Disconnect</button>}
            <span className="hint">On the Google OAuth client, add &lt;this admin&apos;s URL&gt;/api/gmail/callback as an authorized redirect URI.</span>
          </div>
        )}
        <p className="faint" style={{ margin: 0, fontSize: 13 }}>
          The worker picks up changes on its next command or heartbeat (within ~30 s).
          {kind === "cloud" && " Subscription CLIs (Claude Code, Codex, Antigravity CLI on the login backend) need no key here: they use the login stored on the worker machine."}
        </p>
      </div>
      </fieldset>
    </div>
  );
}

