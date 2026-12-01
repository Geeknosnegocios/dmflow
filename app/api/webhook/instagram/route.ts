import { NextRequest, NextResponse, after } from "next/server";
import { drainAutomationJobs } from "@/lib/automation-worker";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyMetaSignature } from "@/lib/signature";
import type { Account, Rule } from "@/types/db";
import { RECEIVE_ONLY_ACCOUNT_ID, isReceiveOnlyAccount } from "@/lib/instagram-webhook-rollout";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (mode !== "subscribe" || !token || !challenge) {
    return new NextResponse("bad request", { status: 400 });
  }

  const sb = supabaseAdmin();
  const { data, error } = await sb
    .from("accounts")
    .select("id")
    .eq("verify_token", token)
    .limit(1)
    .maybeSingle();

  if (error || !data) {
    return new NextResponse("forbidden", { status: 403 });
  }
  return new NextResponse(challenge, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });
}

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-hub-signature-256");
  const sb = supabaseAdmin();


  const headersObj: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headersObj[k] = v;
  });

  let payload: any = null;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    // keep null
  }

  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const firstEntry = entries[0];
  const firstChange =
    firstEntry?.changes?.[0] ??
    (firstEntry?.messaging ? { field: "messaging" } : null);

  const { data: receipt } = await sb.from("raw_webhooks").insert({
    ig_object_id: firstEntry?.id ?? null,
    signature_header: signature,
    signature_valid: null,
    field: firstChange?.field ?? null,
    value_type: firstChange?.value ? typeof firstChange.value : null,
    raw_body: rawBody.slice(0, 8000),
    headers: headersObj,
  }).select("id").single();

  if (!payload) return NextResponse.json({ ok: true });

  for (const entry of entries) {
    const igObjectId: string | undefined = entry?.id;
    if (!igObjectId) continue;

    const { data: account } = await sb
      .from("accounts")
      .select("*")
      .eq("ig_business_id", igObjectId)
      .or(`active.eq.true,id.eq.${RECEIVE_ONLY_ACCOUNT_ID}`)
      .limit(1)
      .maybeSingle<Account>();

    // Only the approved inactive account may validate receipt signatures.
    if (!account || (account.active !== true && !isReceiveOnlyAccount(account)) || !account.app_secret) continue;

    const sigValid = verifyMetaSignature(rawBody, signature, account.app_secret);
    // Meta may batch this account after an unrelated entry. Keep its diagnostic
    // tied to its own object, without updating historical receipts for that ID.
    let accountReceipt = receipt;
    if (isReceiveOnlyAccount(account) && igObjectId !== firstEntry?.id) {
      const { data } = await sb.from("raw_webhooks").insert({
        ig_object_id: igObjectId, signature_header: signature, signature_valid: null,
        field: entry.changes?.[0]?.field ?? (entry.messaging ? "messaging" : null),
        raw_body: rawBody.slice(0, 8000), headers: headersObj,
      }).select("id").single();
      accountReceipt = data;
    }
    if (accountReceipt?.id) await sb
      .from("raw_webhooks")
      .update({ signature_valid: sigValid, matched_account_id: account.id })
      .eq("id", accountReceipt.id)
      .eq("ig_object_id", igObjectId)
      .is("matched_account_id", null);

    if (!sigValid) {
      console.warn(`[dmflow] invalid signature for ${igObjectId}`);
      continue;
    }

    // A valid signature confirms the sender, never permission to automate.
    if (account.active !== true) continue;

    if (Array.isArray(entry.changes)) {
      for (const change of entry.changes) {
        if (change.field === "comments") {
          const value = change.value || {};
          if (typeof value.id !== 'string') continue;
          const queued = await sb.rpc('enqueue_automation_job', { p_account_id:account.id, p_kind:'comment', p_source_id:value.id, p_payload:value });
          if (queued.error) return NextResponse.json({error:'receipt_queue_failed'}, {status:503});
        }
      }
    }

    if (Array.isArray(entry.messaging)) {
      for (const msg of entry.messaging) {
        if (!msg.message?.mid || msg.message?.is_echo || msg.sender?.id === account.ig_business_id) continue;
        const queued = await sb.rpc('enqueue_automation_job', { p_account_id:account.id, p_kind:'message', p_source_id:msg.message.mid, p_payload:msg });
        if (queued.error) return NextResponse.json({error:'receipt_queue_failed'}, {status:503});
      }
    }
  }

  after(async () => { await drainAutomationJobs(sb); });
  return NextResponse.json({ ok: true });
}
