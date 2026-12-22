import CliAccounts from "@/components/CliAccounts";
import type { CommandItem, SettingsRow, WorkerStatus } from "@/components/AgentSettings";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { HOSTED } from "@/lib/hosted";
import { createClient } from "@/lib/supabase/server";

export const metadata = { title: "CLI Account Management" };

// Settings → AI agents: pick provider + model per pipeline agent, see what the local worker reports, and send it
// commands (test, refresh models, pull). Reads are RLS-scoped to the admin; writes go through actions.ts.
export default async function CliAccountsPage() {
  await requireAdmin();
  if (HOSTED) notFound(); // agent settings and worker commands: home PC only
  const supabase = await createClient();
  const [settings, status, commands, secrets, accounts] = await Promise.all([
    supabase.from("agent_settings").select("*"),
    supabase.from("worker_status").select("*").eq("id", 1).maybeSingle(),
    supabase.from("commands").select("id, kind, payload, status, result, error, created_at, finished_at")
      .order("created_at", { ascending: false }).limit(12),
    supabase.rpc("agent_secret_status"),
    supabase.from("cli_accounts").select("*").order("created_at"), // names + set/not set only; values never reach the admin
  ]);
  if (settings.error) throw new Error(settings.error.message);
  return (
    <CliAccounts
      settings={settings.data as unknown as SettingsRow[]}
      status={status.data as unknown as WorkerStatus | null}
      commands={(commands.data ?? []) as unknown as CommandItem[]}
      secrets={secrets.data ?? []}
      accounts={accounts.error ? null : accounts.data ?? []}
    />
  );
}
