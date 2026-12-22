// NexusHQ local worker, v1: keeps the admin's AI agent settings page alive. It signs in to Supabase, reports
// this machine's hardware and every provider's status, and runs admin commands (test a connection, refresh
// model lists, pull an Ollama model). The Upwork job pipeline plugs into runAgent() later (plan §6).
//
// Provider API keys and cloud credentials are set in the admin (AI agents → API keys) and fetched from Supabase
// Vault; only the worker's own sign-in password is stored here.
//
//   npm run worker                              start the worker
//   npm run worker -- --find-jobs[=focus]       start the worker and run Find jobs right away, logging here
//   npm run dev -- --find-jobs[=focus]          same, from the repo root with admin + api
//     add --listings=20 --shortlist=15          this run's accepted (never-seen) listings and shortlist % (instead of the admin's)
//     add --hours=8 --progress=2                scout time cap (default 10 h) and progress report every N minutes (default 2)
//     add --classic-search                      old one-shot search rounds instead of the scout
//     add --estimate=1 --repeat=3               auto-repeat: 1 h slot per run, then 3 h gap, then run again (instead of the admin's)
//   npm run worker -- check                     are the 3 CLIs signed in and connected to the Upwork MCP? (exit 0/1)
//   npm run worker -- keys set worker_password  store the worker's Supabase password (typed characters are shown)
//   npm run worker -- keys list | unset worker_password
import { MCP_CLI_CAPS, MCP_CLIS, nextAutoRunAt } from "@nexushq/shared";
import type { SupabaseClient } from "@supabase/supabase-js";
import os from "node:os";
import { readFileSync } from "node:fs";
import { loadAgentConfigs } from "./agents.ts";
import { handleCommand, type CommandRow } from "./commands.ts";
import { GMAIL_POLL_MS, pollGmail } from "./gmail.ts";
import { detectHardware } from "./hardware.ts";
import { pollTelegramButtons } from "./notify.ts";
import { runFindJobs } from "./pipeline.ts";
import { isLocalSecretName, loadLocalSecrets, LOCAL_SECRET_NAMES, promptHidden, setLocalSecret, syncSecrets } from "./secrets.ts";
import { Status } from "./status.ts";
import { connect, workerLogin } from "./supabase.ts";

const POLL_MS = 3_000;
const FAST_POLL_MS = 1_000; // the link-check lane polls faster
const HEARTBEAT_MS = 30_000;
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function keysCli([action, name]: string[]) {
  if (action === "list" || !action) {
    const have = loadLocalSecrets();
    for (const n of LOCAL_SECRET_NAMES) console.log(`${have[n] ? "✓" : "·"} ${n}`);
    console.log("Provider API keys are set in the admin: Upwork cockpit → AI agents → API keys.");
    return;
  }
  if (!name || !isLocalSecretName(name)) {
    console.error(`Usage: keys set|unset worker_password. Provider API keys are set in the admin (AI agents → API keys), not here.`);
    process.exit(1);
  }
  if (action === "unset") {
    setLocalSecret(name, null);
    console.log(`Removed ${name}.`);
    return;
  }
  if (action === "set") {
    const value = (await promptHidden(`${name}: `)).trim();
    if (!value) return console.log("Nothing entered; unchanged.");
    setLocalSecret(name, value);
    console.log(`Stored ${name}${process.platform === "win32" ? " (DPAPI-encrypted for this Windows user)" : ""}.`);
    return;
  }
  console.error(`Unknown keys action "${action}"`);
  process.exit(1);
}

const SETUP_POLL_MS = 5_000;

// Waits until the admin's setup wizard has written the config and the worker password, then signs in. It keeps
// retrying a failed sign-in too, so finishing (or re-running) setup brings the worker online without a restart.
async function waitForLogin() {
  let said = "";
  for (;;) {
    const login = workerLogin();
    let problem: string;
    if ("missing" in login) {
      problem = `waiting for setup (missing ${login.missing}); finish it in the admin at http://localhost:3100/setup`;
    } else {
      try {
        return { supabase: await connect(login), name: login.name };
      } catch (e) {
        problem = `${(e as Error).message}; retrying (re-run setup in the admin if this persists)`;
      }
    }
    if (problem !== said) log(problem);
    said = problem;
    await new Promise((r) => setTimeout(r, SETUP_POLL_MS));
  }
}

// `--find-jobs[=focus]`: start a Find jobs run as soon as we're signed in, with its log printed here as well as
// in the admin. The worker then carries on with the command loop as usual.
// `--listings=N` and `--shortlist=P` override the admin's "Max listings per run" and "Shortlist %" for that run only.
// concurrently's {@} passthrough shell-escapes the value (`--find-jobs\=react`), hence the backslash unescaping.
const ARGS = process.argv.slice(2).map((a) => a.replace(/\\(.)/g, "$1"));
const flag = (name: string) => {
  const matches = ARGS.flatMap((x, index) => x === `--${name}` || x.startsWith(`--${name}=`) ? [index] : []);
  const index = matches.at(-1);
  if (index === undefined) return null;
  const a = ARGS[index];
  return a === `--${name}` ? (ARGS[index + 1] && !ARGS[index + 1].startsWith("--") ? ARGS[index + 1] : "") : a.slice(name.length + 3).trim();
};
const numFlag = (name: string) => {
  const v = flag(name);
  if (v === null) return undefined;
  const n = Number(v);
  if (!v || !Number.isFinite(n) || n <= 0) throw new Error(`--${name} needs a positive number, got "${v}"`);
  return n;
};
const findJobs = flag("find-jobs")?.slice(0, 200) ?? null;
// --hours=H caps the scout's search time (default 10), --progress=M sets the progress-report interval in minutes
// (default 2), --gold=N keeps the scout searching past --listings until N GOLD jobs are saved (or the time cap), --classic-search uses the old one-shot search rounds instead of the scout.
const findLimits = {
  maxJobs: numFlag("listing") ?? numFlag("listings"), fresh: flag("fresh") !== null, shortlistPercent: numFlag("shortlist"), hours: numFlag("hours"), progressMin: numFlag("progress"), gold: numFlag("gold"),
  classicSearch: flag("classic-search") !== null,
};
// --estimate=H and --repeat=H override the Search agent's "Run time estimate" and "Repeat every" from the admin.
// Auto-repeat runs also reuse the --listings/--shortlist/--hours/--progress flags above.
const repeatFlags = { runEstimateHours: numFlag("estimate"), repeatGapHours: numFlag("repeat") };

// All three CLIs installed and signed in, and each connected to the Upwork MCP. Prints one line per check, saves the
// result to worker_status (so the admin shows it too) and returns whether everything passed.
async function checkConnections(supabase: SupabaseClient, status: Status) {
  await syncSecrets(supabase);
  const configs = await loadAgentConfigs(supabase);
  await Promise.all(MCP_CLIS.map((id) => status.refreshProvider(id, configs.find((c) => c.provider === id))));
  await Promise.all(MCP_CLIS.map((id) => status.refreshMcp(id, "upwork")));
  await status.save();
  let ok = true;
  for (const id of MCP_CLIS) {
    const cli = status.row.providers[id];
    const mcp = status.row.mcp[id]?.upwork;
    const mcpOk = mcp?.auth === "connected";
    ok &&= !!cli?.available && mcpOk;
    console.log(`  ${cli?.available ? "✓" : "✗"} ${MCP_CLI_CAPS[id].label.padEnd(12)} ${cli?.detail ?? "not checked"}`);
    console.log(`  ${mcpOk ? "✓" : "✗"} ${"".padEnd(12)} Upwork MCP: ${mcp?.auth ?? "not checked"}${mcp?.detail ? ` · ${mcp.detail}` : ""}`);
  }
  return ok;
}

// `npm run worker -- check`: sign in, run checkConnections, exit 0 if everything is connected, 1 if not.
async function runCheck() {
  const { supabase, name } = await waitForLogin();
  const status = new Status(supabase, name || os.hostname(), VERSION);
  await status.load();
  log("checking CLIs and the Upwork MCP…");
  const ok = await checkConnections(supabase, status);
  log(ok ? "✓ everything is connected" : "✗ something is not connected (see above)");
  await supabase.auth.signOut();
  process.exit(ok ? 0 : 1);
}

async function findJobsNow(supabase: SupabaseClient, status: Status, focus: string) {
  const sizes = [findLimits.maxJobs && `${findLimits.maxJobs} listings`, findLimits.shortlistPercent && `shortlist ${findLimits.shortlistPercent}%`];
  log(`→ find jobs (--find-jobs)${focus ? ` focus "${focus}"` : ""}${sizes.some(Boolean) ? ` · ${sizes.filter(Boolean).join(", ")}` : ""}`);
  log("checking CLIs and the Upwork MCP first…");
  const connected = await checkConnections(supabase, status);
  const { data: accounts } = await supabase.from("cli_accounts").select("id").limit(1);
  if (!connected && !accounts?.length) {
    log("✗ find jobs skipped: fix the connections above (admin → CLI Account Management), then restart");
    return;
  }
  const beat = setInterval(() => { status.save().catch(() => {}); }, HEARTBEAT_MS);
  try {
    await syncSecrets(supabase);
    const r = await runFindJobs(supabase, focus, { ...findLimits, onLog: (line) => console.log(`  ${line}`) });
    log(`✓ find jobs finished (run ${r.run_id})`);
    console.log([
      "  ┌─ summary ─────────────────────────────",
      `  │ judged by the scout   ${r.found}`,
      `  │ accepted (saved)      ${r.new}`,
      `  │ rejected by the scout ${r.screened_out}`,
      `  │ dropped by gates      ${r.gated_out}`,
      `  │ dropped by Claude     ${r.filtered_out}`,
      `  │ shortlisted           ${r.shortlisted}`,
      `  │ drafted               ${r.drafted}`,
      "  └───────────────────────────────────────",
    ].join("\n"));
  } catch (e) {
    log(`✗ find jobs: ${(e as Error).message}`);
  } finally {
    clearInterval(beat);
  }
  await status.save();
}

async function runWorker() {
  const { supabase, name } = await waitForLogin();
  const status = new Status(supabase, name || os.hostname(), VERSION);
  await status.load();
  status.row.hardware = await detectHardware();
  log(`worker ${VERSION} signed in; ${status.row.hardware.ramGb} GB RAM, ${status.row.hardware.gpus.map((g) => g.model).join(", ") || "no GPU"}`);
  await syncSecrets(supabase);
  await status.refreshAll(await loadAgentConfigs(supabase));
  await status.refreshMcp();
  await status.save();
  if (!status.mcpReady) log("MCP connections are hidden until migration 20261023120000_mcp_connections is applied (re-run /setup with an access token)");
  log("provider and MCP status reported; waiting for commands");

  await resetOrphanedRuns(supabase);
  let lastBeat = Date.now();
  let stopping = false;
  const stop = () => { stopping = true; log("stopping after the current command…"); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const executeCommand = async (cmd: CommandRow) => {
    log(`→ ${cmd.kind}`, JSON.stringify(cmd.payload));
    let update: Record<string, unknown>;
    // Long commands (a Find jobs run takes minutes) keep the heartbeat going so the admin shows us online.
    const beat = setInterval(() => { status.save().catch(() => {}); }, HEARTBEAT_MS);
    try {
      await syncSecrets(supabase); // pick up keys changed in the admin since the last command
      const result = await handleCommand(cmd, { supabase, status });
      update = { status: "done", result, error: null };
      log(`✓ ${cmd.kind}`);
    } catch (e) {
      update = { status: "error", error: (e as Error).message.slice(0, 2000) };
      log(`✗ ${cmd.kind}: ${(e as Error).message}`);
    } finally {
      clearInterval(beat);
    }
    await supabase.from("commands").update({ ...update, finished_at: new Date().toISOString() }).eq("id", cmd.id);
    await status.save();
    lastBeat = Date.now();
  };

  // Serialize account setup dialogs across the main queue and the dedicated setup lane.
  let setupTail: Promise<void> = Promise.resolve();
  const execute = (cmd: CommandRow) => {
    if (cmd.kind !== "cli_account") return executeCommand(cmd);
    const task = setupTail.then(() => executeCommand(cmd));
    setupTail = task.catch(() => {});
    return task;
  };

  // Account setup must stay available even while the initial Scout search or quota wait is running.
  void (async () => {
    while (!stopping) {
      try {
        const { data: queued, error } = await supabase.from("commands").select("id")
          .eq("kind", "cli_account").eq("status", "queued").order("created_at").limit(1).maybeSingle();
        if (error) throw error;
        if (queued) {
          const { data: claimed, error: claimError } = await supabase.from("commands")
            .update({ status: "running", claimed_at: new Date().toISOString() })
            .eq("id", queued.id).eq("status", "queued")
            .select("id, kind, payload").maybeSingle();
          if (claimError) throw claimError;
          if (claimed) { await execute(claimed as CommandRow); continue; }
        }
      } catch (e) {
        log(`CLI account setup lane: ${(e as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, FAST_POLL_MS));
    }
  })();
  if (findJobs !== null) await findJobsNow(supabase, status, findJobs);

  // Fast lane: a pasted Upwork link is checked and drafted right away, even while a long Find jobs run is busy in the
  // main loop below (being among the first proposals is the whole point). It only ever claims link commands.
  void (async () => {
    while (!stopping) {
      try {
        const { data } = await supabase.rpc("claim_fast_command");
        const cmd = (data as CommandRow[] | null)?.[0];
        if (cmd) { await execute(cmd); continue; }
      } catch (e) {
        log(`fast lane error: ${(e as Error).message}`);
      }
      await new Promise((r) => setTimeout(r, FAST_POLL_MS));
    }
  })();

  // Gmail watcher: Upwork invitation / job-alert emails become priority link-check commands (the fast lane above picks
  // them up). Does nothing until Gmail is connected in the admin; backs off up to 10 min while Gmail errors.
  void (async () => {
    let wait = GMAIL_POLL_MS;
    while (!stopping) {
      try {
        const n = await pollGmail(supabase);
        if (n) log(`gmail: queued ${n} priority job(s) from Upwork emails`);
        wait = GMAIL_POLL_MS;
      } catch (e) {
        log(`gmail watcher error: ${(e as Error).message}`);
        wait = Math.min(wait * 2, 600_000);
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  })();

  // Telegram buttons: taps on "I will bid" / "Skip" under a draft alert update the job's stage. Idle until the bot is set up.
  void (async () => {
    let wait = 0;
    while (!stopping) {
      try {
        const configured = await pollTelegramButtons(supabase);
        wait = configured ? 0 : 30_000;
      } catch (e) {
        log(`telegram buttons error: ${(e as Error).message}`);
        wait = Math.min((wait || 2_000) * 2, 120_000);
      }
      if (wait) await new Promise((r) => setTimeout(r, wait));
    }
  })();

  while (!stopping) {
    try {
      const { data, error } = await supabase.rpc("claim_next_command");
      if (error) throw new Error(`claim_next_command: ${error.message}`);
      const cmd = (data as CommandRow[] | null)?.[0];
      if (cmd) {
        await execute(cmd);
        continue; // drain the queue before sleeping
      }
      if (Date.now() - lastBeat > HEARTBEAT_MS) {
        if (await autoRunIfDue(supabase, status)) { lastBeat = Date.now(); continue; }
        await resetOrphanedRuns(supabase);
        await syncSecrets(supabase);
        status.row.hardware = { ...status.row.hardware, freeRamGb: (await detectHardware()).freeRamGb };
        await status.save();
        lastBeat = Date.now();
      }
    } catch (e) {
      log(`loop error: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  await supabase.auth.signOut();
}

const [cmd, ...rest] = process.argv.slice(2);
(cmd === "keys" ? keysCli(rest) : cmd === "check" ? runCheck() : runWorker()).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});

// Auto-repeat (Search agent → "Repeat every"): when the worker is idle and the last run's slot + gap has passed, start a
// Find jobs run with the admin's settings. Never overlaps: it is only called between commands, and skips while a run is open.
// Nothing happens until there is at least one finished run to time from.
async function autoRunIfDue(supabase: SupabaseClient, status: Status): Promise<boolean> {
  const search = (await loadAgentConfigs(supabase)).find((c) => c.agent === "search");
  const opts = {
    ...search?.options,
    runEstimateHours: repeatFlags.runEstimateHours ?? search?.options.runEstimateHours,
    repeatGapHours: repeatFlags.repeatGapHours ?? search?.options.repeatGapHours,
  };
  if (!opts.repeatGapHours) return false;
  const { data } = await supabase.from("job_runs").select("started_at, finished_at, status").order("started_at", { ascending: false }).limit(1);
  const last = (data as { started_at: string; finished_at: string | null; status: string }[] | null)?.[0] ?? null;
  if (!last || last.status === "running" || last.status === "stopping") return false;
  const due = nextAutoRunAt(opts, last);
  if (!due || Date.now() < due.getTime()) return false;
  log(`→ auto-repeat: next run was due ${due.toISOString().slice(11, 16)} UTC, starting Find jobs`);
  const beat = setInterval(() => { status.save().catch(() => {}); }, HEARTBEAT_MS);
  try {
    await syncSecrets(supabase);
    const r = await runFindJobs(supabase, findJobs ?? "", { ...findLimits, fresh: false, onLog: (line) => console.log(`  ${line}`) });
    log(`✓ auto-repeat run ${r.run_id}: ${r.new} saved, ${r.shortlisted} shortlisted, ${r.drafted} drafted`);
  } catch (e) {
    log(`✗ auto-repeat run: ${(e as Error).message}`); // the failed run's finish time starts the next slot + gap
  } finally {
    clearInterval(beat);
  }
  await status.save();
  return true;
}

// Only called while no command is running, so any run still marked running/stopping lost its worker (crash or restart).
async function resetOrphanedRuns(supabase: SupabaseClient) {
  const note = "Reset: the worker stopped during this run";
  await supabase.from("commands").update({ status: "error", error: note, finished_at: new Date().toISOString() }).eq("status", "running");
  const { data } = await supabase.from("job_runs")
    .update({ status: "error", error: note, finished_at: new Date().toISOString() })
    .in("status", ["running", "stopping"]).select("id");
  const ids = ((data ?? []) as { id: string }[]).map((r) => r.id);
  if (!ids.length) return;
  // Their saved jobs stay in "found": the next Find jobs run filters and drafts them first instead of losing them.
  log(`reset ${ids.length} orphaned run(s); their unfinished jobs stay in Found for the next run`);
}
