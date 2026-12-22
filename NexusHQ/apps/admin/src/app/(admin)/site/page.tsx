import { requireAdmin } from "@/lib/auth";
import { HOSTED } from "@/lib/hosted";
import { createClient } from "@/lib/supabase/server";
import SecretsCard from "@/components/SecretsCard";

export const metadata = { title: "Site settings" };

export default async function SiteSettingsPage() {
  await requireAdmin();
  const { data } = HOSTED ? { data: [] } : await (await createClient()).rpc("agent_secret_status");
  const now = Date.now();
  return <>
    <div className="page-head"><div><div className="kicker">Settings</div><h1>Site settings</h1></div></div>
    {!HOSTED && <>
      <SecretsCard secrets={data ?? []} now={now} kind="email" />
      <SecretsCard secrets={data ?? []} now={now} kind="notify" />
    </>}
    <div className="card empty"><h2 style={{ fontSize: 18 }}>Coming later</h2><p>SEO defaults and the entry modal.</p></div>
  </>;
}
