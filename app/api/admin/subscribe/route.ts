import { NextRequest, NextResponse } from "next/server";
import { getProfile } from "@/lib/auth";
import { requireOwnedAccount } from "@/lib/selected-account";
import { getSubscribedApps, whoAmI } from "@/lib/meta";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Inspection only. Subscribing webhooks requires a separate approved rollout.
export async function GET(req: NextRequest) {
  const profile = await getProfile();
  if (!profile) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const accountId = new URL(req.url).searchParams.get("account_id");
  if (!accountId) return NextResponse.json({ error: "account_id required" }, { status: 400 });
  try {
    const account = await requireOwnedAccount(profile.id, accountId);
    const [me, subscriptions] = await Promise.all([
      whoAmI({ accessToken: account.ig_access_token }),
      getSubscribedApps({ accessToken: account.ig_access_token }),
    ]);
    return NextResponse.json({ account: { id: account.id, name: account.name }, me, subscriptions });
  } catch {
    return NextResponse.json({ error: "account unavailable" }, { status: 403 });
  }
}

export async function POST() {
  return NextResponse.json({ error: "Webhook activation requires a separately approved rollout" }, { status: 403 });
}
