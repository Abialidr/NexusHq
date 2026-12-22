import type { SupabaseClient } from "@supabase/supabase-js";
import { MCP_SERVER_IDS, isMcpCli, isMcpServerId, type McpCli, type AgentConfig, type McpEntryStatus, type ProviderChoice } from "@nexushq/shared";
import { agyCommand } from "./adapters/cli.ts";
import { adapterFor } from "./adapters/index.ts";
import { inTerminalWindow, mcpAdd, mcpLogin, mcpRemove, mcpStatus } from "./mcp.ts";
import { resolveCommand, run, StoppedError } from "./proc.ts";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Resolved } from "./proc.ts";

type Account = { id: string; provider: McpCli; enabled: boolean; name: string; is_default: boolean; status?: { authenticated?: boolean; accountEmail?: string | null; checkedAt?: string; quota?: Quota; models?: { id: string }[]; mcp?: Record<string, McpEntryStatus> } };
type Bucket = { window: string; remaining_fraction: number; reset_time: string };
type Quota = { groups?: { name: string; buckets: Bucket[] }[] };

function accountCommand(account: Account) {
  return account.provider === "agy_cli" ? agyCommand(account.id) : resolveCommand(account.provider === "claude_cli" ? "claude" : "codex");
}

function validateEmail(value: unknown): string | null {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

export function parseAccountAuth(provider: McpCli, result: { code: number | null; stdout: string; stderr: string }): { authenticated: boolean; accountEmail: string | null } {
  if (result.code !== 0) return { authenticated: false, accountEmail: null };
  if (provider === "claude_cli") {
    try {
      const parsed = JSON.parse(result.stdout);
      return { authenticated: parsed.loggedIn === true, accountEmail: parsed.loggedIn === true ? validateEmail(parsed.email) : null };
    } catch { return { authenticated: false, accountEmail: null }; }
  }
  const output = `${result.stdout}\n${result.stderr}`;
  const email = /(?:Signed|Logged) in as\s+([^\s()]+@[^\s()]+)/i.exec(output)?.[1];
  return { authenticated: true, accountEmail: validateEmail(email) };
}

// Codex login status does not expose the email. Its local app server supports a read-only account lookup.
async function readCodexAccountEmail(cmd: Resolved): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(cmd.file, [...cmd.prefix, "app-server"], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    child.stderr.resume();
    let done = false;
    const finish = (email: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      resolve(email);
    };
    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
    const timer = setTimeout(() => finish(null), 12_000);
    child.once("error", () => finish(null));
    child.once("close", () => finish(null));
    child.stdin.on("error", () => finish(null));
    lines.on("line", (line) => {
      try {
        const response = JSON.parse(line);
        if (response.id === 0) {
          if (!response.result) return finish(null);
          send({ method: "initialized" });
          send({ id: 1, method: "account/read", params: { refreshToken: false } });
        }
        if (response.id === 1) finish(validateEmail(response.result?.account?.email));
      } catch { /* Ignore non-protocol output. */ }
    });
    send({ id: 0, method: "initialize", params: { clientInfo: { name: "nexushq-account-status", version: "1.0" } } });
  });
}

async function accountAuthentication(account: Account) {
  const cmd = accountCommand(account);
  if (!cmd) return { authenticated: false, accountEmail: null };
  const args = account.provider === "agy_cli" ? ["login", "--status"] : account.provider === "claude_cli" ? ["auth", "status", "--json"] : ["login", "status"];
  const auth = await run(cmd, args, { timeoutMs: 30_000 });
  return parseAccountAuth(account.provider, auth);
}

async function accountAuthenticated(account: Account): Promise<boolean> {
  return (await accountAuthentication(account)).authenticated;
}

async function authenticateAccount(account: Account): Promise<void> {
  const cmd = accountCommand(account);
  if (!cmd) throw new Error("CLI is not installed");
  const args = account.provider === "claude_cli" ? ["auth", "login"] : ["login"];
  const result = await inTerminalWindow(cmd, args, `NexusHQ: sign in to ${account.name}`);
  if (result.timedOut || result.code !== 0 || !(await accountAuthenticated(account))) throw new Error("CLI sign-in was not verified.");
}

export async function checkCliAccount(db: SupabaseClient, account: Account) {
  const cmd = accountCommand(account);
  const version = cmd && await run(cmd, ["--version"], { timeoutMs: 20_000 });
  const { authenticated, accountEmail: reportedEmail } = await accountAuthentication(account);
  const accountEmail = reportedEmail ?? (authenticated && cmd && account.provider === "codex_cli" ? await readCodexAccountEmail(cmd).catch(() => null) : null);
  let quota: Quota | undefined;
  if (authenticated && cmd && account.provider === "agy_cli") {
    const result = await run(cmd, ["usage", "--json"], { timeoutMs: 30_000 });
    try {
      if (result.code === 0) quota = JSON.parse(result.stdout).command?.data;
    } catch { /* Unknown quota remains explicit. */ }
  }
  const models = authenticated ? await adapterFor(account.provider).listModels({ provider: account.provider, account_id: account.id, model: "" }).catch(() => []) : [];
  const mcp = Object.fromEntries(await Promise.all(MCP_SERVER_IDS.map(async (server) => [
    server, await mcpStatus(account.provider, server, account.id),
  ])));
  const status = {
    installed: version?.code === 0, version: version?.stdout.trim().split("\n")[0]?.slice(0, 120),
    authenticated, accountEmail, quota, models, mcp, activeAgent: active.get(account.id) ?? null, checkedAt: new Date().toISOString(),
  };
  const { error } = await db.from("cli_accounts").update({ status }).eq("id", account.id);
  if (error) throw new Error(error.message);
  return status;
}

export async function refreshCliAccounts(db: SupabaseClient) {
  const { data, error } = await db.from("cli_accounts").select("id,provider,enabled,name,is_default");
  if (error) return; // Existing databases may not yet have the account migration.
  await Promise.all((data as Account[]).filter((account) => !active.has(account.id)).map((account) => checkCliAccount(db, account).catch(() => undefined)));
}

export async function manageCliAccount(db: SupabaseClient, payload: Record<string, unknown>) {
  if (payload.action === "check" && !payload.account_id) return refreshCliAccounts(db);
  const { data, error } = await db.from("cli_accounts").select("id,provider,enabled,name,is_default").eq("id", String(payload.account_id)).maybeSingle();
  if (error || !data || !isMcpCli(data.provider)) throw new Error(error?.message ?? "Unknown CLI account");
  const account = data as Account;
  const server = payload.server;
  const changing = payload.action !== "check";
  if (changing && active.has(account.id)) throw new Error("This account is currently running an agent. Wait for its current call to finish before changing authentication.");
  if (changing) active.set(account.id, "account setup");
  let checked: Awaited<ReturnType<typeof checkCliAccount>> | undefined;
  try {
    if (payload.action === "login") {
      await authenticateAccount(account);
    } else if (payload.action !== "check") {
      if (!isMcpServerId(server)) throw new Error("Unknown MCP server");
      if (payload.action === "mcp_add") await mcpAdd(account.provider, server, account.id);
      else if (payload.action === "mcp_login") {
        if (!(await accountAuthenticated(account))) await authenticateAccount(account);
        if (account.provider === "agy_cli") {
          await mcpAdd(account.provider, server, account.id);
          const cmd = accountCommand(account);
          if (!cmd) throw new Error("AGY is not installed");
          if ((await mcpStatus(account.provider, server, account.id)).auth !== "connected") {
            await inTerminalWindow(cmd, ["--prompt-interactive", "/mcp"], `NexusHQ: authenticate ${server} in /mcp, then close AGY`);
          }
        } else await mcpLogin(account.provider, server, account.id);
      }
      else if (payload.action === "mcp_remove") await mcpRemove(account.provider, server, account.id);
      else throw new Error("Unknown CLI action");
    }
  } finally {
    if (changing) active.delete(account.id);
    checked = await checkCliAccount(db, account);
  }
  if (payload.action === "login" && !checked?.authenticated) throw new Error("The CLI sign-in was not verified.");
  if (payload.action === "mcp_login" && checked?.mcp[String(server)]?.auth !== "connected") throw new Error("MCP sign-in was not verified.");
  return { account: account.id };
}

let accountDb: SupabaseClient | undefined;
const blockedUntil = new Map<string, number>();
const active = new Map<string, string>();
const quotaError = /quota|rate.?limit|resource.?exhausted|429|too many requests|usage limit|capacity/i;
const authError = /unauthenticated|not (signed|logged) in|sign in again|login required/i;

export function configureAccountRuntime(db: SupabaseClient) {
  accountDb = db;
}

export function quotaState(account: Account) {
  const buckets = account.status?.quota?.groups?.flatMap((g) => g.buckets) ?? [];
  const now = Date.now();
  const exhausted = buckets.filter((b) => b.remaining_fraction <= 0 && Date.parse(b.reset_time) > now);
  const wake = Math.max(blockedUntil.get(account.id) ?? 0, ...exhausted.map((b) => Date.parse(b.reset_time)));
  const remaining = buckets.filter((b) => b.window === "5h" && Date.parse(b.reset_time) > now);
  return { wake, remaining: remaining.length ? Math.min(...remaining.map((b) => b.remaining_fraction)) : -1 };
}

export function compareAccountPriority(a: { index: number; remaining: number }, b: { index: number; remaining: number }) {
  return a.index === 0 ? -1 : b.index === 0 ? 1 : b.remaining - a.remaining || a.index - b.index;
}

export async function executeWithAccounts<T>(
  cfg: AgentConfig,
  call: (choice: AgentConfig) => Promise<T>,
  opts: { signal?: AbortSignal; onRetry?: (why: string) => void | Promise<void> } = {},
): Promise<T> {
  if (!cfg.account_id || !accountDb) return call(cfg);
  const choices: ProviderChoice[] = [cfg, ...(cfg.backup_accounts ?? []), ...(cfg.fallback && !cfg.backup_accounts?.length ? [{ ...cfg.fallback, account_id: cfg.fallback.provider }] : [])];
  const tried = new Set<string>();
  while (true) {
    if (opts.signal?.aborted) throw new StoppedError();
    const { data, error } = await accountDb.from("cli_accounts").select("*").in("id", choices.map((c) => c.account_id));
    if (error) throw new Error(error.message);
    const accounts = (data ?? []) as Account[];
    // Refresh snapshots for accounts that have never been checked or whose quota window is stale.
    for (const account of accounts) {
      if (!account.enabled || active.has(account.id)) continue;
      const checkedAt = Date.parse(account.status?.checkedAt ?? "");
      if (!Number.isFinite(checkedAt) || Date.now() - checkedAt > 120_000) {
        account.status = await checkCliAccount(accountDb, account).catch(() => account.status);
      }
    }
    const candidates = choices.flatMap((choice, index) => {
      const account = accounts.find((a) => a.id === choice.account_id && a.provider === choice.provider);
      if (!account?.enabled || !account.status?.authenticated) return [];
      if (cfg.mcp && cfg.mcp.server !== "upwork") return [];
      if (cfg.mcp && account.status.mcp?.upwork?.auth !== "connected") return [];
      return [{ choice, account, index, ...quotaState(account) }];
    });
    const available = candidates.filter((c) => c.wake <= Date.now() && !tried.has(c.account.id) && !active.has(c.account.id))
      .sort(compareAccountPriority);
    const next = available[0];
    if (next) {
      active.set(next.account.id, cfg.agent);
      try {
        await opts.onRetry?.(`Using ${next.account.name} (${cfg.agent})`);
        await accountDb.from("cli_accounts").update({ status: { ...next.account.status, activeAgent: cfg.agent } }).eq("id", next.account.id);
        return await call({ ...cfg, ...next.choice, fallback: null, backup_accounts: [] });
      } catch (e) {
        if (e instanceof StoppedError || opts.signal?.aborted) throw new StoppedError();
        const message = (e as Error).message;
        await opts.onRetry?.(`${next.account.name}: ${message.slice(0, 300)}`);
        if (quotaError.test(message)) {
          const current = await checkCliAccount(accountDb, next.account).catch(() => undefined);
          next.account.status = current ?? next.account.status;
          const reported = quotaState(next.account).wake;
          blockedUntil.set(next.account.id, reported > Date.now() ? reported : Date.now() + 5 * 60_000);
        } else {
          tried.add(next.account.id);
          if (authError.test(message)) await checkCliAccount(accountDb, next.account).catch(() => undefined);
        }
      } finally {
        try {
          let snapshot = next.account.status;
          const cmd = next.account.provider === "agy_cli" ? accountCommand(next.account) : null;
          if (cmd) {
            const result = await run(cmd, ["usage", "--json"], { timeoutMs: 30_000 });
            const quota = result.code === 0 ? JSON.parse(result.stdout).command?.data : undefined;
            snapshot = { ...snapshot, quota };
          }
          await accountDb.from("cli_accounts").update({ status: { ...snapshot, activeAgent: null } }).eq("id", next.account.id);
        } catch { /* The next check will refresh an unavailable snapshot. */ }
        active.delete(next.account.id);
      }
      continue;
    }
    const pending = candidates.filter((c) => !tried.has(c.account.id));
    if (!pending.length) throw new Error("All assigned CLI accounts failed, are disabled, or need authentication/MCP setup.");
    const wake = Math.min(...pending.map((c) => active.has(c.account.id) ? Date.now() + 1000 : Math.max(c.wake, Date.now() + 1000)));
    await opts.onRetry?.(`Waiting for an available CLI account until ${new Date(wake).toISOString()}`);
    try { await delay(Math.max(1000, Math.min(wake - Date.now(), 120_000)), undefined, { signal: opts.signal }); }
    catch { throw new StoppedError(); }
  }
}

