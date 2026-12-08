// Google redirects here after consent. Checks the CSRF state, swaps the code for tokens and stores the refresh token and
// OAuth client in Supabase Vault (set_agent_secret, admin only) so the worker's Gmail watcher can use them.
import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

export async function GET(req: NextRequest) {
  await requireAdmin();
  const back = (flag: string) => {
    const res = NextResponse.redirect(new URL(`/agents?gmail=${flag}`, req.url));
    res.cookies.delete({ name: "gmail_oauth_state", path: "/api/gmail" });
    return res;
  };
  const supabase = await createClient();
  const { data: clientData } = await supabase.rpc("get_gmail_oauth_client");
  const client = (clientData ?? {}) as { gmail_client_id?: string; gmail_client_secret?: string };
  const clientId = client.gmail_client_id, clientSecret = client.gmail_client_secret;
  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  if (req.nextUrl.searchParams.get("error")) return back("denied");
  if (!clientId || !clientSecret) return back("missing-client");
  if (!code || !state || state !== req.cookies.get("gmail_oauth_state")?.value) return back("bad-state");

  const redirectUri = `${req.nextUrl.origin}/api/gmail/callback`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
  });
  if (!tokenRes.ok) return back("token-failed");
  const tokens = (await tokenRes.json()) as { refresh_token?: string };
  if (!tokens.refresh_token) return back("no-refresh-token");

  const { error } = await supabase.rpc("set_agent_secret", { p_name: "gmail_refresh_token", p_value: tokens.refresh_token });
  if (error) return back("save-failed");
  return back("connected");
}
