import { NextRequest, NextResponse } from "next/server";
import { getProfile } from "@/lib/auth";
import { requireOwnedAccount } from "@/lib/selected-account";
import { getSubscribedApps, whoAmI } from "@/lib/meta";
import { RECEIVE_ONLY_ACCOUNT_ID, isReceiveOnlyAccount, subscribeReceiveOnly } from "@/lib/instagram-webhook-rollout";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Inspection is separate from the narrowly approved receive-only rollout below.
export async function GET(req: NextRequest) {
  const profile = await getProfile();
  if (!profile) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const accountId = new URL(req.url).searchParams.get("account_id");
  if (!accountId) return NextResponse.json({ error: "account_id required" }, { status: 400 });
  try {
    const account = await requireOwnedAccount(profile.id, accountId);
    if (new URL(req.url).searchParams.get("diagnostics") === "1") {
      if (!isReceiveOnlyAccount(account)) return NextResponse.json({ error: "account outside rollout" }, { status: 403 });
      const { data, error } = await supabaseAdmin().from("raw_webhooks")
        .select("id,received_at,field,signature_valid,matched_account_id")
        .eq("ig_object_id", account.ig_business_id).eq("matched_account_id", account.id)
        .order("received_at", { ascending: false }).limit(5);
      if (error) return NextResponse.json({ error: "diagnostics unavailable" }, { status: 503 });
      return NextResponse.json({ account_id: account.id, automation_active: false, receipts: data ?? [] });
    }
    const [me, subscriptions] = await Promise.all([
      whoAmI({ accessToken: account.ig_access_token }),
      getSubscribedApps({ accessToken: account.ig_access_token }),
    ]);
    return NextResponse.json({ account: { id: account.id, name: account.name }, me, subscriptions });
  } catch {
    return NextResponse.json({ error: "account unavailable" }, { status: 403 });
  }
}

export async function POST(req?: NextRequest) {
  if (!req || req.headers.get("origin") !== new URL(req.url).origin) {
    return NextResponse.json({ error: "same-origin request required" }, { status: 403 });
  }
  const profile = await getProfile();
  if (!profile) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => null);
  if (!body || body.account_id !== RECEIVE_ONLY_ACCOUNT_ID ||
    body.confirmation !== "receive_only_comments_messages" ||
    Object.keys(body).some(key => !["account_id", "confirmation"].includes(key))) {
    return NextResponse.json({ error: "explicit receive-only scope required" }, { status: 400 });
  }
  let account;
  try { account = await requireOwnedAccount(profile.id, body.account_id); }
  catch { return NextResponse.json({ error: "account unavailable" }, { status: 403 }); }
  if (account.owner_user_id !== profile.id || !isReceiveOnlyAccount(account)) {
    return NextResponse.json({ error: "account outside inactive rollout" }, { status: 403 });
  }
  try { return NextResponse.json(await subscribeReceiveOnly(account)); }
  catch {
    return NextResponse.json({ error: "subscription not confirmed; inspect before retry" }, { status: 502 });
  }
}
