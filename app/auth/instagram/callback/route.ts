import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import crypto from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { getProfile } from "@/lib/auth";
import { instagramRedirectUri, persistInactiveConnection } from "@/lib/instagram-connection";
import { ACCOUNT_COOKIE } from "@/lib/selected-account";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ConnectionStage = "short_token" | "long_token" | "identity" | "identity_validation" |
  "account_lookup" | "account_insert" | "account_update" | "session_cookie";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const store = await cookies();
  const expectedState = store.get("ig_oauth_state")?.value;
  const userId = store.get("ig_oauth_user")?.value;
  const expectedUsername = store.get("ig_oauth_username")?.value;
  for (const key of ["ig_oauth_state", "ig_oauth_user", "ig_oauth_username"]) store.delete(key);
  const profile = await getProfile();
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!profile || profile.id !== userId || !code || !state || state !== expectedState || expectedUsername !== "andrey.geek") {
    return redirectWithError(url.origin, "Sessão de conexão inválida. Inicie novamente.");
  }
  if (url.searchParams.has("error")) return redirectWithError(url.origin, "Conexão não autorizada no Instagram.");
  const appId = process.env.META_IG_APP_ID ?? process.env.NEXT_PUBLIC_META_IG_APP_ID;
  const appSecret = process.env.META_IG_APP_SECRET;
  if (!appId || !appSecret) return redirectWithError(url.origin, "App Instagram não configurado.");

  const reference = crypto.randomUUID();
  let stage: ConnectionStage = "short_token";
  let diagnostics: { http_status?: number; provider_code?: number; provider_subcode?: number; provider_reason?: string;
    token_family?: "instagram" | "facebook" | "other"; secret_format_valid?: boolean; unsupported_object?: "token_endpoint" | "other" } = {};
  function enter(next: ConnectionStage) { stage = next; diagnostics = {}; }
  async function readProviderResponse(response: Response) {
    diagnostics.http_status = response.status;
    const json = await response.json();
    // Never log provider messages, request URLs, response bodies or thrown errors.
    for (const [target, value] of [["provider_code", json?.error?.code ?? json?.code],
      ["provider_subcode", json?.error?.error_subcode]] as const) {
      if (typeof value === "number" && Number.isSafeInteger(value)) diagnostics[target] = value;
    }
    if (!response.ok) {
      const message = json?.error?.message ?? json?.error_message;
      // Classification is a fixed vocabulary; no provider-supplied text leaves this function.
      diagnostics.provider_reason = typeof message !== "string" ? "unclassified"
        : /client.?secret|app.?secret|application secret|client credentials/i.test(message) ? "app_credentials"
        : /platform app|app.?id|application.?id/i.test(message) ? "app_identity"
        : /access.?token|parse.*token/i.test(message) ? "access_token"
        : /redirect.?uri/i.test(message) ? "redirect_uri"
        : /authorization.?code|matching code/i.test(message) ? "authorization_code"
        : /permission|scope/i.test(message) ? "permissions"
        : /unsupported.*request/i.test(message) ? "unsupported_request" : "unclassified";
      if (diagnostics.provider_reason === "unsupported_request" && typeof message === "string") {
        diagnostics.unsupported_object = /["']access_token["']/.test(message) ? "token_endpoint" : "other";
      }
    }
    return json;
  }
  try {
    const shortRes = await fetch("https://api.instagram.com/oauth/access_token", {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: appId, client_secret: appSecret,
        grant_type: "authorization_code", redirect_uri: instagramRedirectUri(req.url), code }),
    });
    const shortJson = await readProviderResponse(shortRes);
    if (!shortRes.ok || !shortJson.access_token) throw new Error("short_token");
    enter("long_token");
    diagnostics.token_family = typeof shortJson.access_token === "string" && shortJson.access_token.startsWith("IG")
      ? "instagram" : typeof shortJson.access_token === "string" && shortJson.access_token.startsWith("EAA") ? "facebook" : "other";
    diagnostics.secret_format_valid = /^[a-f0-9]{32}$/i.test(appSecret);
    const longUrl = new URL("https://graph.instagram.com/access_token");
    longUrl.search = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: appSecret, access_token: shortJson.access_token }).toString();
    const longRes = await fetch(longUrl, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const longJson = await readProviderResponse(longRes);
    if (!longRes.ok || !longJson.access_token || !Number.isFinite(longJson.expires_in) || longJson.expires_in <= 0) throw new Error("long_token");
    enter("identity");
    const userRes = await fetch("https://graph.instagram.com/v25.0/me?fields=id,user_id,username,account_type", {
      headers: { Authorization: `Bearer ${longJson.access_token}` }, cache: "no-store", signal: AbortSignal.timeout(20_000),
    });
    const identity = await readProviderResponse(userRes);
    if (!userRes.ok) throw new Error("identity");
    enter("identity_validation");
    const admin = supabaseAdmin();
    const savedId = await persistInactiveConnection({
      async findByInstagramId(id) {
        enter("account_lookup");
        const { data, error } = await admin.from("accounts").select("id,owner_user_id").eq("ig_business_id", id).maybeSingle();
        if (error) throw new Error("lookup");
        return data;
      },
      async insert(row) {
        enter("account_insert");
        const { data, error } = await admin.from("accounts").insert(row).select("id").single();
        if (error) throw new Error("insert");
        return data;
      },
      async update(id, owner, row) {
        enter("account_update");
        const { data, error } = await admin.from("accounts").update(row).eq("id", id).eq("owner_user_id", owner).select("id").single();
        if (error) throw new Error("update");
        return data;
      },
    }, { userId: profile.id, identity, expectedUsername, appId, appSecret,
      accessToken: longJson.access_token, expiresAt: new Date(Date.now() + longJson.expires_in * 1000).toISOString(),
      verifyToken: `dmflow_verify_${crypto.randomBytes(24).toString("hex")}` });
    enter("session_cookie");
    store.set(ACCOUNT_COOKIE, savedId, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 30 * 86400 });
    console.info("[instagram_connection]", { reference, stage: "connection_saved", outcome: "saved_inactive" });
    return NextResponse.redirect(new URL("/dashboard/settings?connected=1", url.origin));
  } catch {
    console.error("[instagram_connection]", { reference, stage, outcome: "failed", ...diagnostics });
    return redirectWithError(url.origin, `Não foi possível concluir a conexão (etapa: ${stage}; referência: ${reference}).`, stage, reference);
  }
}

function redirectWithError(origin: string, message: string, stage?: ConnectionStage, reference?: string) {
  const destination = new URL("/dashboard/settings", origin);
  destination.searchParams.set("ig_error", message);
  if (stage) destination.searchParams.set("ig_stage", stage);
  if (reference) destination.searchParams.set("ig_ref", reference);
  return NextResponse.redirect(destination);
}
