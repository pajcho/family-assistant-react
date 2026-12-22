// supabase/functions/gcal-oauth-start/index.ts
//
// Step 1 of connecting a Google account: build the Google OAuth consent URL and
// hand it back to the client, which then redirects the browser to it.
//
// Runs with the default verify_jwt = true, so the platform has already verified
// the caller's session. We pull their user id from the JWT `sub` and bake it
// into a short-lived, HMAC-signed `state`. The callback (which Google hits with
// no Supabase session) trusts that signature to know whose tokens these are.
//
// We request `calendar.readonly` (read-only mirror - never write back) plus
// `openid email` so the callback can read which Google account just connected.
// Google lets the member untick calendar access on the consent screen; the
// callback refuses such a grant. `access_type=offline` + `prompt=consent`
// guarantee a refresh_token every time.

import {
  CONNECTED_APP_REFUSAL,
  decodeAccessTokenClaims,
  isOAuthClientToken,
} from "../_shared/authProof.ts";
import { CALENDAR_SCOPE } from "../_shared/google.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SCOPES = ["openid", "email", CALENDAR_SCOPE].join(" ");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return json({ error: "missing_auth_header" }, 401);
  const claims = decodeAccessTokenClaims(authHeader.replace(/^Bearer\s+/i, ""));
  const callerId = claims?.sub;
  if (!callerId) return json({ error: "unauthorized" }, 401);
  // A connected app never links a Google account.
  if (isOAuthClientToken(claims)) return json({ error: CONNECTED_APP_REFUSAL }, 403);

  const clientId = Deno.env.get("GOOGLE_CLIENT_ID");
  const stateSecret = Deno.env.get("GCAL_STATE_SECRET");
  if (!clientId || !stateSecret) return json({ error: "gcal_not_configured" }, 500);

  // Must EXACTLY match a redirect URI registered in the Google Cloud console.
  // Set GCAL_REDIRECT_URI explicitly so local (localhost:54321) and prod
  // (<ref>.supabase.co) don't fall back to the container-internal SUPABASE_URL.
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const redirectUri =
    Deno.env.get("GCAL_REDIRECT_URI") ?? `${supabaseUrl}/functions/v1/gcal-oauth-callback`;

  const state = await signState({ uid: callerId, exp: nowSec() + 600 }, stateSecret);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return json({ url: `${GOOGLE_AUTH_URL}?${params.toString()}` });
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

// ── HMAC-signed state ──────────────────────────────────────────────────────
// state = base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload)).
// The callback recomputes the HMAC to trust `uid`/`exp` without a DB round-trip.

async function signState(payload: object, secret: string): Promise<string> {
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = b64urlEncode(await hmac(body, secret));
  return `${body}.${sig}`;
}

async function hmac(data: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
