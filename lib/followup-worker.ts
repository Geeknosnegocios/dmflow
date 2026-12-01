import { supabaseAdmin } from "@/lib/supabase";
import { sendDirectMessage } from "@/lib/meta";
import { buildTrackedButtons, resolveBaseUrl } from "@/lib/tracking";
import { interpolate } from "@/lib/placeholders";
import type { Account, Rule } from "@/types/db";
import { canSendFollowup } from "@/lib/instagram-connection";


export async function processDueFollowups(req: Request, deadline=Date.now()+20_000) {
  const sb = supabaseAdmin();
  const baseUrl = resolveBaseUrl(req);
  const now = new Date().toISOString();

  // Read all required pages before sending: writes would move offset-based pages.
  // Incompatible account/rule relations remain untouched without starving later work.
  const pending: any[] = [];
  for (let offset = 0; pending.length < 50; offset += 50) {
    const { data: page, error } = await sb.from("followups")
      .select("*, account:accounts!inner(id,active,ig_username), rule:rules!inner(id,active,account_id)")
      .eq("account.active", true).neq("account.ig_username", "andreyogeek").eq("rule.active", true)
      .eq("automation_version", 1).eq("send_state", "not_started").is("sent_at", null).is("skipped_reason", null).lte("scheduled_for", now)
      .order("scheduled_for", { ascending: true }).order("id", { ascending: true })
      .range(offset, offset + 49);
    if (error) throw new Error("followup_lookup_failed");
    for (const item of page ?? []) {
      if (item.rule?.account_id !== item.account_id) continue;
      pending.push(item);
      if (pending.length === 50) break;
    }
    if (!page || page.length < 50) break;
  }

  const results: any[] = [];

  for (const followup of (pending ?? []) as any[]) {
    if(Date.now()+9_000>=deadline)break;
    const { data: rule } = await sb
      .from("rules")
      .select("*")
      .eq("id", followup.rule_id)
      .maybeSingle<Rule>();
    const { data: account } = await sb
      .from("accounts")
      .select("*")
      .eq("id", followup.account_id)
      .maybeSingle<Account>();

    if (!rule || !account) {
      await sb
        .from("followups")
        .update({ skipped_reason: "rule_or_account_missing" })
        .eq("id", followup.id);
      results.push({ id: followup.id, status: "skipped", reason: "missing" });
      continue;
    }

    if (!canSendFollowup(account, rule, followup.account_id)) {
      results.push({ id: followup.id, status: "deferred", reason: "automation_disabled" });
      continue;
    }

    const window = await sb.from('dm_senders').select('last_inbound_at')
      .eq('account_id',account.id).eq('ig_user_id',followup.ig_user_id).maybeSingle();
    if (window.error) { results.push({id:followup.id,status:'deferred',reason:'window_lookup_failed'}); continue; }
    const last = Date.parse(window.data?.last_inbound_at ?? '');
    if (!Number.isFinite(last) || last > Date.now() || Date.now()-last >= 24*3600*1000) {
      await sb.from('followups').update({skipped_reason:'messaging_window_closed',send_state:'suppressed'}).eq('id',followup.id).eq('automation_version',1);
      results.push({id:followup.id,status:'skipped',reason:'messaging_window_closed'}); continue;
    }

    // Skip if user already clicked (conversion achieved)
    const { data: clicked } = await sb
      .from("tracked_links")
      .select("id")
      .eq("event_id", followup.event_id)
      .gt("click_count", 0)
      .limit(1);

    if (clicked && clicked.length > 0) {
      await sb
        .from("followups")
        .update({ skipped_reason: "already_clicked" })
        .eq("id", followup.id);
      results.push({ id: followup.id, status: "skipped", reason: "converted" });
      continue;
    }

    if (!rule.followup_message) {
      await sb
        .from("followups")
        .update({ skipped_reason: "no_message" })
        .eq("id", followup.id);
      continue;
    }

    const personalized = interpolate(rule.followup_message, {
      username: null, // followup doesn't have username context readily; optional enhancement
    });

    const buttons = rule.followup_buttons ?? rule.dm_buttons ?? [];
    const tracked =
      buttons.length > 0
        ? await buildTrackedButtons({
            buttons,
            accountId: account.id,
            ruleId: rule.id,
            eventId: followup.event_id,
            igUserId: followup.ig_user_id,
            baseUrl,
          })
        : [];

    const dm = await sendDirectMessage({
      context: { accountId: account.id, ruleId: rule.id, eventId: followup.event_id, sourceId: followup.id, followupId: followup.id },
      recipientId: followup.ig_user_id,
      message: personalized,
      buttons: tracked.length > 0 ? tracked : null,
      accessToken: account.ig_access_token,
    });

    // Outcome is recorded atomically by finish_automation_action. Never mark a
    // failed/uncertain request as sent, and never replay a consumed action.

    results.push({
      id: followup.id,
      status: dm.ok ? "sent" : "failed",
      error: dm.ok ? null : dm.error,
    });
  }

  return ({
    checked: (pending ?? []).length,
    processed: results.length,
    sent: results.filter((r) => r.status === "sent").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
    results,
  });
}
