"use client";

// AI agents → Connections: which MCP servers (Upwork) are added to and signed in on each local CLI. Every button is
// a command the worker runs with that CLI's own `mcp` subcommands; "Connect" opens the OAuth sign-in in a browser on
// the worker's machine. Rows that are already connected need nothing.
import Icon from "@/components/Icon";
import {
  AGENTS, MCP_CLI_CAPS, MCP_CLIS, MCP_LOGIN_TIMEOUT_MS, MCP_SERVER_IDS, MCP_SERVERS, PROVIDERS,
  type McpAuth, type McpCli, type McpServerId, type McpStatusMap, type ProviderId,
} from "@nexushq/shared";

interface PendingCommand {
  kind: string;
  payload: Record<string, unknown>;
  status: string;
}

type Send = (kind: string, payload: Record<string, unknown>, done: string) => Promise<void>;

const AUTH_CHIP: Record<McpAuth, [string, string]> = {
  connected: ["pub", "Connected"],
  needs_auth: ["pending", "Sign-in needed"],
  failed: ["draft", "Error"],
  not_added: ["hidden", "Not added"],
  unknown: ["plain", "Added"],
};

export default function McpConnections({ mcp, cliStatus, online, usedBy, commands, send, now }: {
  mcp: McpStatusMap | undefined;
  cliStatus: Partial<Record<ProviderId, { available: boolean; detail: string }>>;
  online: boolean;
  usedBy: Partial<Record<ProviderId, string[]>>;
  commands: PendingCommand[];
  send: Send;
  now: number;
}) {
  const inFlight = (cli: McpCli, server: McpServerId) =>
    commands.find((c) => (c.status === "queued" || c.status === "running") && c.kind.startsWith("mcp_") &&
      (c.payload.cli === undefined || c.payload.cli === cli) && (c.payload.server === undefined || c.payload.server === server));

  return (
    <div className="card agent-card">
      <div className="card-head" style={{ flexWrap: "wrap" }}>
        <div><b style={{ fontSize: 16 }}>Connections</b>
          <div className="faint" style={{ fontSize: 13 }}>Verify CLI authentication and manage MCP connections for each account.</div>
        </div>
        <button className="btn sm" disabled={!online || !mcp} onClick={() => send("mcp_check", {}, "Checking every connection…")}>
          <Icon name="search" /> Check all
        </button>
      </div>
      <div className="card-pad" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {!mcp && <div className="notice"><Icon name="info" /><div>Connections require the MCP migration. Open <a href="/setup">Setup</a> to install it.</div></div>}
        {MCP_CLIS.map((cli) => {
          const def = PROVIDERS[cli];
          const caps = MCP_CLI_CAPS[cli];
          const ps = cliStatus[cli];
          const ready = online && !!ps?.available;
          const users = usedBy[cli] ?? [];
          const checking = commands.some((c) => (c.status === "queued" || c.status === "running") && c.kind === "refresh_models" && (c.payload.provider ?? cli) === cli);
          return (
            <fieldset className="fieldset" key={cli}>
              <legend>{def.label}</legend>
              <div className="row-flex" style={{ flexWrap: "wrap", gap: 8 }}>
                <span className={`chip ${ready ? "pub" : "draft"} plain`}>{checking ? "Checking…" : !online ? "Worker offline" : ready ? "Connected" : "Not connected"}</span>
                {users.length > 0 && <span className="chip label plain">Used by {users.join(", ")}</span>}
                <button className="btn sm ghost" disabled={!online || checking} onClick={() => send("refresh_models", { provider: cli }, `Checking ${def.label}…`)}>Check CLI</button>
              </div>
              <p className="hint">{ps?.detail ?? "Not checked yet."}</p>
              {!ready && (
                <details className="setup"><summary>How to install and log in</summary>
                  <ol>{def.setup.map((step, i) => <li key={i}><Code text={step} /></li>)}</ol>
                  {def.note && <p className="faint">{def.note}</p>}
                </details>
              )}
              <ul className="secret-list">
                {MCP_SERVER_IDS.map((serverId) => {
                  const server = MCP_SERVERS[serverId];
                  const st = mcp?.[cli]?.[serverId];
                  const auth: McpAuth = st?.auth ?? "unknown";
                  const busy = inFlight(cli, serverId);
                  const disabled = !ready || !mcp || !!busy;
                  const target = { cli, server: serverId };
                  return <li key={serverId}>
                    <label>
                      <b>{server.label}</b>
                      <span className={`chip ${AUTH_CHIP[auth][0]} plain`}>{busy ? "Working…" : !st ? "Not checked" : AUTH_CHIP[auth][1]}</span>
                      <span className="hint">{st ? `${st.detail} · checked ${ago(st.checkedAt, now)}` : "Check the connection on the worker PC."}</span>
                    </label>
                    <div className="row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
                      {!st?.added && <button className="btn sm primary" disabled={disabled} onClick={() => send("mcp_add", target, `Adding ${server.label}…`)}>Add</button>}
                      {caps.canLogin && auth !== "connected" && <button className="btn sm" disabled={disabled} onClick={() => send("mcp_login", target, "Opening sign-in on the worker PC…")}>Sign in</button>}
                      <button className="btn sm ghost" disabled={disabled} onClick={() => send("mcp_check", target, `Checking ${server.label}…`)}>Check</button>
                      {st?.added && <button className="btn sm ghost danger" disabled={disabled} onClick={() => {
                        if (confirm(`Remove ${server.label} from ${caps.label}?`)) send("mcp_remove", target, "Removing connection…");
                      }}>Remove</button>}
                    </div>
                    {server.warning && <p className="hint">{server.warning}</p>}
                  </li>;
                })}
              </ul>
            </fieldset>
          );
        })}
      </div>
    </div>
  );
}

// Which agents use each CLI, from the saved agent settings (shown as "Used by Judge, Writer").
export function cliUsers(settings: { agent: string; provider: ProviderId }[]): Partial<Record<ProviderId, string[]>> {
  const out: Partial<Record<ProviderId, string[]>> = {};
  for (const s of settings) {
    if (!(PROVIDERS[s.provider]?.mode === "cli")) continue;
    (out[s.provider] ??= []).push(AGENTS.find((a) => a.id === s.agent)?.label ?? s.agent);
  }
  return out;
}

// Renders `inline code` spans in setup steps.
function Code({ text }: { text: string }) {
  return <>{text.split(/(`[^`]+`)/).map((part, i) => (part.startsWith("`") ? <code key={i} className="mono">{part.slice(1, -1)}</code> : part))}</>;
}

function ago(iso: string, now: number) {
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(0, s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}
