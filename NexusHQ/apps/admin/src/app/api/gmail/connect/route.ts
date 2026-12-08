// "Connect Gmail": sends the signed-in admin to Google's consent screen (read-only Gmail scope). The OAuth client id and
// secret are the ones saved in the admin (Supabase Vault, read back through get_gmail_oauth_client); the callback stores
// the resulting refresh token in the vault for the worker. No env variables are involved.
import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

export async function GET(req: NextRequest) {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase.rpc("get_gmail_oauth_client");
  const client = (data ?? {}) as { gmail_client_id?: string; gmail_client_secret?: string };
  const clientId = client.gmail_client_id;
  if (!clientId || !client.gmail_client_secret) {
    return NextResponse.redirect(new URL("/agents?gmail=missing-client", req.url));
  }
  const state = randomBytes(24).toString("base64url");
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${req.nextUrl.origin}/api/gmail/callback`,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/gmail.readonly",
    access_type: "offline",
    prompt: "consent", // always return a refresh token, even on reconnect
    include_granted_scopes: "true",
    state,
  }).toString();
  const res = NextResponse.redirect(url);
  res.cookies.set("gmail_oauth_state", state, { httpOnly: true, secure: req.nextUrl.protocol === "https:", sameSite: "lax", path: "/api/gmail", maxAge: 600 });
  return res;
}
