import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import crypto from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { getProfile } from "@/lib/auth";
import { instagramRedirectUri, persistInactiveConnection } from "@/lib/instagram-connection";
import { ACCOUNT_COOKIE } from "@/lib/selected-account";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

  try {
    const shortRes = await fetch("https://api.instagram.com/oauth/access_token", {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: appId, client_secret: appSecret,
        grant_type: "authorization_code", redirect_uri: instagramRedirectUri(req.url), code }),
    });
    const shortJson = await shortRes.json();
    if (!shortRes.ok || !shortJson.access_token) throw new Error("short_token");
    const longUrl = new URL("https://graph.instagram.com/access_token");
    longUrl.search = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: appSecret, access_token: shortJson.access_token }).toString();
    const longRes = await fetch(longUrl, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const longJson = await longRes.json();
    if (!longRes.ok || !longJson.access_token || !Number.isFinite(longJson.expires_in) || longJson.expires_in <= 0) throw new Error("long_token");
    const userRes = await fetch("https://graph.instagram.com/v25.0/me?fields=id,user_id,username,account_type", {
      headers: { Authorization: `Bearer ${longJson.access_token}` }, cache: "no-store", signal: AbortSignal.timeout(20_000),
    });
    const identity = await userRes.json();
    if (!userRes.ok) throw new Error("identity");
    const admin = supabaseAdmin();
    const savedId = await persistInactiveConnection({
      async findByInstagramId(id) {
        const { data, error } = await admin.from("accounts").select("id,owner_user_id").eq("ig_business_id", id).maybeSingle();
        if (error) throw new Error("lookup");
        return data;
      },
      async insert(row) {
        const { data, error } = await admin.from("accounts").insert(row).select("id").single();
        if (error) throw new Error("insert");
        return data;
      },
      async update(id, owner, row) {
        const { data, error } = await admin.from("accounts").update(row).eq("id", id).eq("owner_user_id", owner).select("id").single();
        if (error) throw new Error("update");
        return data;
      },
    }, { userId: profile.id, identity, expectedUsername, appId, appSecret,
      accessToken: longJson.access_token, expiresAt: new Date(Date.now() + longJson.expires_in * 1000).toISOString(),
      verifyToken: `dmflow_verify_${crypto.randomBytes(24).toString("hex")}` });
    store.set(ACCOUNT_COOKIE, savedId, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 30 * 86400 });
    return NextResponse.redirect(new URL("/dashboard/settings?connected=1", url.origin));
  } catch {
    return redirectWithError(url.origin, "Não foi possível salvar a conexão. Confira o app, a conta e as permissões antes de tentar novamente.");
  }
}

function redirectWithError(origin: string, message: string) {
  const destination = new URL("/dashboard/settings", origin);
  destination.searchParams.set("ig_error", message);
  return NextResponse.redirect(destination);
}
