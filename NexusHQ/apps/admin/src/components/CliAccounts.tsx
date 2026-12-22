"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { WORKER_ONLINE_MS } from "@nexushq/shared";
import { queueCommand, saveCliAccount, setCliAccountEnabled, removeCliAccount } from "@/app/actions";
import type { Database } from "@/lib/database.types";
import { AGENTS, MCP_SERVER_IDS, MCP_SERVERS, type McpEntryStatus } from "@nexushq/shared";
import { useToast } from "@/components/ui";
import McpConnections, { cliUsers } from "@/components/McpConnections";
import SecretsCard, { type SecretStatus } from "@/components/SecretsCard";
import type { SettingsRow, WorkerStatus, CommandItem } from "@/components/AgentSettings";

type AccountRow = Database["public"]["Tables"]["cli_accounts"]["Row"];
type AccountState = { installed?: boolean; version?: string; authenticated?: boolean; accountEmail?: string | null; checkedAt?: string; activeAgent?: string | null; mcp?: Record<string, McpEntryStatus>; quota?: { groups?: { name: string; buckets: { window: string; remaining_fraction: number; reset_time: string }[] }[] } };

export default function CliAccounts({ settings, status, commands, secrets, accounts }: {
  settings: SettingsRow[];
  status: WorkerStatus | null;
  commands: CommandItem[];
  secrets: SecretStatus[];
  accounts: AccountRow[] | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const busy = commands.some((c) => c.status === "queued" || c.status === "running");
  const accountBusy = (id?: string) => commands.some((c) =>
    (c.status === "queued" || c.status === "running") && c.kind === "cli_account" &&
    c.payload.account_id === id);
  useEffect(() => {
    const timer = setInterval(() => { setNow(Date.now()); router.refresh(); }, busy ? 2500 : 15000);
    return () => clearInterval(timer);
  }, [busy, router]);
  const online = !!status?.last_seen_at && now - new Date(status.last_seen_at).getTime() < WORKER_ONLINE_MS;
  const send = async (kind: string, payload: Record<string, unknown>, done: string) => {
    const result = await queueCommand(kind, payload);
    if (result.ok) { toast(done); router.refresh(); }
    else toast(result.error);
  };
  return <>
    <div className="page-head">
      <div><div className="kicker">Upwork cockpit</div><h1>CLI Account Management</h1>
        <p>Manage accounts and MCP connections on the worker PC.</p>
      </div>
      <span className={`chip ${online ? "pub" : "hidden"}`}>{online ? "Worker online" : "Worker offline"}</span>
    </div>

    {accounts === null ? <>
      <div className="notice">Install the CLI accounts migration in Setup to add individual AGY accounts.</div>
      <McpConnections mcp={status ? status.mcp : {}} cliStatus={status?.providers ?? {}} online={online}
        usedBy={cliUsers(settings)} commands={commands} send={send} now={now} />
    </> : <div className="card agent-card">
      <div className="card-head">
        <b>CLI accounts</b>
        <button className="btn sm" disabled={accountBusy()} onClick={() => send("cli_account", { action: "check" }, "Checking accounts…")}>Check all</button>
      </div>
      <div className="card-pad">
        <p className="hint">Adding an account launches sign-in on your worker PC. Add &amp; authenticate configures each MCP and opens its authorization flow. {!online && "The worker is offline; setup requests will wait until it starts."}</p>
        <div className="row-flex" style={{ gap: 8, marginBottom: 16 }}>
          <input className="input" aria-label="New AGY account name" placeholder="Account name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn primary" disabled={adding} onClick={async () => {
            setAdding(true);
            let next = accounts.filter((account) => account.provider === "agy_cli").length + 1;
            while (accounts.some((account) => account.name === `AGY Account ${next}`)) next++;
            const result = await saveCliAccount(name.trim() || `AGY Account ${next}`);
            setAdding(false);
            router.refresh();
            if (result.ok) { setName(""); toast(online ? "Account added. Complete Google sign-in in the browser on the worker PC." : "Account added. Authentication will start when the worker comes online."); }
            else toast(result.error);
          }}>Add &amp; sign in to AGY</button>
        </div>
        {accounts.map((account) => {
          const st = account.status as unknown as AccountState;
          const sharedLogin = st.accountEmail ? accounts.find((other) => other.id !== account.id && other.provider === account.provider && (other.status as unknown as AccountState).accountEmail?.toLowerCase() === st.accountEmail?.toLowerCase()) : undefined;
          const users = settings.filter((row) => (row.account_id ?? row.provider) === account.id || row.backup_accounts?.some((b) => b.account_id === account.id)).map((row) => AGENTS.find((a) => a.id === row.agent)?.label ?? row.agent);
          const accountPending = accountBusy(account.id);
          const pendingCommand = commands.find((c) => c.kind === "cli_account" && c.payload.account_id === account.id && (c.status === "queued" || c.status === "running"));
          const action = (type: string, server?: string) => send("cli_account", { action: type, account_id: account.id, ...(server ? { server } : {}) },
            online ? "Command queued. Complete any sign-in prompt on the worker PC." : "Command queued for when the worker comes online.");
          return <fieldset className="fieldset" key={account.id} style={{ marginBottom: 12 }}>
            <legend>{account.name}</legend>
            <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className="chip plain">{account.provider}</span>
              <span className={`chip ${st.authenticated ? "pub" : "draft"} plain`}>{!online ? "Worker offline" : st.checkedAt ? st.authenticated ? "Connected" : "Not connected" : "Not checked"}</span>
              {st.activeAgent && <span className="chip pub plain">Running {st.activeAgent}</span>}
              {users.length > 0 && <span className="chip label plain">Used by {users.join(", ")}</span>}
              {pendingCommand && <span className="chip draft plain">{pendingCommand.status === "running" ? "Working…" : "Queued"}</span>}
              <button className="btn sm" disabled={accountPending} onClick={() => action("check")}>Check</button>
              <button className="btn sm" disabled={accountPending} onClick={() => action("login")}>{st.authenticated ? "Reauthenticate" : "Sign in"}</button>
              <button className="btn sm" onClick={async () => {
                const result = await setCliAccountEnabled(account.id, !account.enabled);
                if (!result.ok) toast(result.error); else router.refresh();
              }}>{account.enabled ? "Disable" : "Enable"}</button>
              {!account.is_default && <button className="btn sm danger" disabled={users.length > 0 || accountPending} onClick={async () => {
                if (!confirm("Remove this account from the registry? Local authentication files will be retained.")) return;
                const result = await removeCliAccount(account.id);
                if (!result.ok) toast(result.error); else router.refresh();
              }}>Remove account</button>}
            </div>
            <p className="hint">{st.version ?? "Version not checked"}</p>
            {st.authenticated && <p className="hint"><b>Signed in as</b> {st.accountEmail ?? "Email not reported by CLI"}
              {sharedLogin && <span className="chip draft plain" style={{ marginLeft: 8 }}>Same login as {sharedLogin.name}</span>}
            </p>}
            {(st.quota?.groups ?? []).map((group) => <div key={group.name}>
              <b>{group.name}</b>
              <div className="row-flex" style={{ gap: 10, flexWrap: "wrap" }}>
                {group.buckets.map((bucket) => <span key={bucket.window} className="hint">{bucket.window}: {Math.round(bucket.remaining_fraction * 100)}% remaining · resets {new Date(bucket.reset_time).toLocaleString()}</span>)}
              </div>
            </div>)}
            {!st.quota?.groups?.length && <p className="hint">Five-hour and weekly quota unavailable.</p>}
            {MCP_SERVER_IDS.map((server) => <div className="row-flex" style={{ gap: 8, marginTop: 10, flexWrap: "wrap" }} key={server}>
              <b>{MCP_SERVERS[server].label}</b>
              <span className={`chip ${st.mcp?.[server]?.auth === "connected" ? "pub" : "draft"} plain`}>{st.mcp?.[server]?.auth ?? "Not checked"}</span>
              <button className="btn sm" disabled={accountPending || st.mcp?.[server]?.auth === "connected"} onClick={() => action("mcp_login", server)}>
                {st.mcp?.[server]?.auth === "connected" ? "Connected" : st.mcp?.[server]?.added ? "Authenticate" : "Add & authenticate"}
              </button>
              {st.mcp?.[server]?.added && <button className="btn sm ghost danger" disabled={accountPending} onClick={() => { if (confirm("Remove MCP connection?")) action("mcp_remove", server); }}>Remove</button>}
            </div>)}
          </fieldset>;
        })}
      </div>
    </div>}
    {commands.some((c) => c.kind === "cli_account" || c.kind.startsWith("mcp_")) && <div className="card agent-card">
      <div className="card-head"><b>Recent account commands</b></div>
      <ul className="cmd-list">
        {commands.filter((c) => c.kind === "cli_account" || c.kind.startsWith("mcp_")).map((c) => <li key={c.id}>
          <span className={`chip ${c.status === "done" ? "pub" : c.status === "error" ? "draft" : "pending"} plain`}>{c.status}</span>
          <b>{String(c.payload.action ?? c.kind)}</b>
          <span className="hint">{accounts?.find((a) => a.id === c.payload.account_id)?.name ?? String(c.payload.cli ?? "All accounts")}</span>
          {c.error && <div className="cmd-detail err">{c.error}</div>}
        </li>)}
      </ul>
    </div>}
    <SecretsCard secrets={secrets} now={now} kind="cloud" />
  </>;
}
