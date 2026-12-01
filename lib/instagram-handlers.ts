import { reserveFollowGate, processFollowGateMessage } from "./follow-gate";
import { isOwnInstagramComment, permitsTestComment, publicReplyFor } from "@/lib/comment-rules";
import { pickRule } from "@/lib/match";
import { replyToComment, sendPrivateReply, sendDirectMessage } from "@/lib/meta";
import { buildTrackedButtons, resolveBaseUrl, TrackedButton } from "@/lib/tracking";
import { interpolate } from "@/lib/placeholders";
import { dispatchOutgoing } from "@/lib/outgoing-webhook";
import { checkSentimentFilter } from "@/lib/sentiment";
import { pickVariant } from "@/lib/variant-picker";
import type { Account, Rule } from "@/types/db";

function collectButtons(rule: Rule): TrackedButton[] {
  if (Array.isArray(rule.dm_buttons) && rule.dm_buttons.length > 0) {
    return rule.dm_buttons.map((b) => ({ url: b.url, title: b.title }));
  }
  if (rule.dm_button_url && rule.dm_button_text) {
    return [{ url: rule.dm_button_url, title: rule.dm_button_text }];
  }
  return [];
}

function maybeFireWebhook(
  account: Account,
  eventType: string,
  payload: Record<string, any>
) {
  if (!account.outgoing_webhook_url) return;
  const events = account.outgoing_webhook_events ?? ["event.created"];
  if (!events.includes(eventType) && !events.includes("*")) return;
  // fire and forget
  dispatchOutgoing({
    accountId: account.id,
    webhookUrl: account.outgoing_webhook_url,
    webhookSecret: account.outgoing_webhook_secret,
    eventType,
    payload,
  }).catch(() => {});
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function handleComment(
  sb: any,
  account: Account,
  value: any,
  baseUrl: string,
  allowedRuleIds?: string[], resume = false
) {
  const commentId: string | undefined = value.id;
  if (!commentId || isOwnInstagramComment(value.from, account)) return;

  const commentText: string = value.text ?? "";
  const mediaId: string | undefined = value.media?.id;
  const originalMediaId: string | undefined = value.media?.original_media_id;

  const { data: existing } = await sb
    .from("events")
    .select("*")
    .eq("account_id", account.id)
    .eq("ig_comment_id", commentId)
    .maybeSingle();
  if (existing && !resume) return;

  const { data: allRulesRaw } = await sb
    .from("rules")
    .select("*")
    .eq("account_id", account.id)
    .eq("active", true)
    .eq("trigger_type", "comment");
  const allRules = (allRulesRaw ?? []) as Rule[];
  const rules = allRules.filter(
    (r) => (!allowedRuleIds || allowedRuleIds.includes(r.id)) && (r.platform ?? "instagram") === "instagram" &&
      permitsTestComment(r, value.from, process.env.DMFLOW_TEST_COMMENTERS) &&
      (!r.post_id || r.post_id === mediaId || r.post_id === originalMediaId)
  );

  const rule = pickRule(commentText, rules);
  if (existing && existing.rule_id !== (rule?.id ?? null)) return;

  // Sentiment filter — skip if negative (only if enabled + rule matched)
  if (rule && account.sentiment_filter_enabled && commentText.length > 0) {
    const filter = await checkSentimentFilter({
      accountId: account.id,
      minConfidence: account.sentiment_min_confidence ?? 0.7,
      commentText,
    });
    if (filter.shouldBlock) {
      await sb.from("events").insert({
        account_id: account.id,
        rule_id: rule.id,
        ig_comment_id: commentId,
        ig_media_id: mediaId ?? null,
        ig_user_id: value.from?.id ?? null,
        ig_username: value.from?.username ?? null,
        comment_text: commentText,
        matched_keyword: rule.keyword,
        public_reply_sent: false,
        dm_sent: false,
        dm_error: `sentiment_blocked: ${filter.result?.label} ${filter.result?.confidence.toFixed(2)}`,
        raw_payload: value,
      });
      return;
    }
  }

  // Cria event primeiro (sem outcome) pra ter event_id pros tracked links
  const { data: eventRow } = existing ? { data: existing } : await sb
    .from("events")
    .insert({
      account_id: account.id,
      rule_id: rule?.id ?? null,
      ig_comment_id: commentId,
      ig_media_id: mediaId ?? null,
      ig_user_id: value.from?.id ?? null,
      ig_username: value.from?.username ?? null,
      comment_text: commentText,
      matched_keyword: rule?.keyword ?? null,
      public_reply_sent: false,
      dm_sent: false,
      raw_payload: value,
    })
    .select("id")
    .single();

  if (!eventRow?.id) return;
  const eventId = eventRow.id;

  let flowSessionId:string|null=null;
  if(rule?.follow_gate){
    flowSessionId=await reserveFollowGate(sb,account,rule,eventId,value.from?.id,value.from?.username);
    if(!flowSessionId){await sb.from('events').update({dm_state:'suppressed',dm_error:'follow_gate_unavailable'}).eq('id',eventId);return;}
  }

  let publicReplySent = false;
  let publicReplyError: string | null = null;
  let dmSent = false;
  let dmError: string | null = null;

  if (rule) {
    const picked = pickVariant(rule);
    const originalButtons =
      picked.buttons && picked.buttons.length > 0
        ? picked.buttons
        : collectButtons(rule);

    const trackedButtons =
      !rule.follow_gate && !existing?.dm_sent && originalButtons.length > 0
        ? await buildTrackedButtons({
            buttons: originalButtons,
            accountId: account.id,
            ruleId: rule.id,
            eventId,
            igUserId: value.from?.id,
            baseUrl,
          })
        : [];

    const opening = rule.follow_gate ? (rule.follow_prompt || `Siga @${account.ig_username} e responda ${rule.continuation_keyword || 'PRONTO'} para receber o material.`) : picked.message;
    const personalizedMsg = interpolate(opening, {
      username: value.from?.username ?? null,
    });

    const dm = existing?.dm_sent ? {ok:false as const,error:"already_accepted"} : await sendPrivateReply({
      context: { accountId: account.id, ruleId: rule.id, eventId, sourceId: commentId },
      commentId,
      message: personalizedMsg,
      buttons: !rule.follow_gate && trackedButtons.length > 0 ? trackedButtons : null,
      accessToken: account.ig_access_token,
    });
    dmSent = existing?.dm_sent === true || dm.ok;
    if (!dm.ok) dmError = dm.error;
    if(flowSessionId && dm.ok){
      const completed=await sb.rpc('complete_follow_gate_opening',{p_session_id:flowSessionId,p_recipient_id:dm.data.recipient_id});
      if(completed.error||completed.data!==true)throw new Error('follow_gate_recipient_binding_failed');
    }

    const publicReply = publicReplyFor(rule, commentId);
    if (publicReply && dmSent) {
      const r = await replyToComment({
        context: { accountId: account.id, ruleId: rule.id, eventId, sourceId: commentId },
        commentId,
        message: publicReply,
        accessToken: account.ig_access_token,
      });
      publicReplySent = r.ok;
      if (!r.ok) publicReplyError = r.error;
    }

    // Track variant hit
    if (picked.variant_index !== null && dm.ok) {
      const hits = [...(rule.variant_hits ?? [])];
      while (hits.length <= picked.variant_index) hits.push(0);
      hits[picked.variant_index] = (hits[picked.variant_index] ?? 0) + 1;
      await sb.from("rules").update({ variant_hits: hits }).eq("id", rule.id);
      if (eventId) {
        await sb
          .from("events")
          .update({ variant_index: picked.variant_index })
          .eq("id", eventId);
      }
    }


  }

  // The action ledger owns outcome writes, including uncertain results.

  // Schedule follow-up if configured
  if (dmSent && rule && !rule.follow_gate && rule.followup_delay_hours && rule.followup_message && eventId && value.from?.id) {
    const scheduled = new Date(
      Date.now() + rule.followup_delay_hours * 3600 * 1000
    ).toISOString();
    await sb.from("followups").insert({
      event_id: eventId,
      rule_id: rule.id,
      account_id: account.id,
      ig_user_id: value.from.id,
      scheduled_for: scheduled,
      automation_version: 1,
    });
  }

  // Fire outgoing webhook
  maybeFireWebhook(account, "event.created", {
    event_id: eventId,
    rule_id: rule?.id ?? null,
    rule_name: rule?.name ?? null,
    trigger_type: "comment",
    ig_comment_id: commentId,
    ig_user_id: value.from?.id ?? null,
    ig_username: value.from?.username ?? null,
    comment_text: commentText,
    matched_keyword: rule?.keyword ?? null,
    dm_sent: dmSent,
    public_reply_sent: publicReplySent,
  });
}

function detectStoryReply(message: any): { isStoryReply: boolean; storyId: string | null; storyUrl: string | null } {
  if (!message) return { isStoryReply: false, storyId: null, storyUrl: null };

  // Format 1: message.reply_to.story
  const replyStory = message.reply_to?.story;
  if (replyStory) {
    return {
      isStoryReply: true,
      storyId: replyStory.id ?? null,
      storyUrl: replyStory.url ?? null,
    };
  }

  // Format 2: attachments[].type === "story_mention"
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  for (const a of attachments) {
    if (a?.type === "story_mention") {
      return {
        isStoryReply: true,
        storyId: a.payload?.id ?? null,
        storyUrl: a.payload?.url ?? null,
      };
    }
  }

  return { isStoryReply: false, storyId: null, storyUrl: null };
}

export async function handleMessage(
  sb: any,
  account: Account,
  msg: any,
  baseUrl: string,
  allowedRuleIds?: string[], resume = false
) {
  const senderId: string | undefined = msg.sender?.id;
  const recipientId: string | undefined = msg.recipient?.id;
  if (!senderId || !recipientId || ![account.ig_business_id,account.ig_page_id].includes(recipientId)) return;

  // Skip echoes (messages sent BY the account)
  if (senderId === account.ig_business_id || msg.message?.is_echo) return;

  // Skip read receipts, reactions, etc — only process real messages
  if (!msg.message || msg.message.is_deleted) return;

  const messageMid: string | undefined = msg.message?.mid;
  const messageText: string = msg.message?.text ?? "";
  const storyMeta = detectStoryReply(msg.message);

  const { data: existing } = await sb.from('events').select('*').eq('account_id',account.id).eq('ig_comment_id',messageMid ?? '').maybeSingle();
  if (existing && !resume) return;

  // Only a real, signed inbound message can create/extend a conversation window.
  // The RPC deduplicates MID and first-message detection in one transaction.
  if (!messageMid || !Number.isFinite(msg.timestamp)) return;
  const inboundAt = new Date(msg.timestamp);
  if (!Number.isFinite(inboundAt.getTime()) || inboundAt.getTime() > Date.now()) return;
  const { data: inbound, error: inboundError } = await sb.rpc('record_instagram_inbound', {
    p_account_id: account.id, p_user_id: senderId, p_message_id: messageMid,
    p_inbound_at: inboundAt.toISOString(),
  });
  if (inboundError || (!inbound?.length && !existing)) return;
  const isFirstDm = inbound?.[0]?.is_first_dm === true || existing?.matched_keyword === '[first_dm]';

  if(await processFollowGateMessage(sb,account,msg,baseUrl,allowedRuleIds,existing))return;

  if(existing?.dm_sent)return;

  // Priority: story_reply > first_dm welcome
  let rule: Rule | null = null;
  let matchedKeyword: string | null = null;

  if (storyMeta.isStoryReply) {
    const { data: storyRulesRaw } = await sb
      .from("rules")
      .select("*")
      .eq("account_id", account.id)
      .eq("active", true)
      .eq("trigger_type", "story_reply")
      .order("priority", { ascending: false });
    const storyRules = ((storyRulesRaw ?? []) as Rule[]).filter(
      (r) => (!allowedRuleIds || allowedRuleIds.includes(r.id)) && (!r.story_id || r.story_id === storyMeta.storyId)
    );

    for (const candidate of storyRules) {
      if (candidate.match_mode === "any") {
        rule = candidate;
        matchedKeyword = "[story_any]";
        break;
      }
      if (candidate.keyword && messageText) {
        const text = messageText.toLowerCase();
        const kw = candidate.keyword.toLowerCase();
        if (
          (candidate.match_mode === "contains" && text.includes(kw)) ||
          (candidate.match_mode === "exact" && text === kw) ||
          (candidate.match_mode === "starts_with" && text.startsWith(kw))
        ) {
          rule = candidate;
          matchedKeyword = candidate.keyword;
          break;
        }
      }
    }
  }

  if (!rule && isFirstDm) {
    const { data: welcomeRulesRaw } = await sb
      .from("rules")
      .select("*")
      .eq("account_id", account.id)
      .eq("active", true)
      .eq("trigger_type", "first_dm")
      .order("priority", { ascending: false })
      .limit(1);
    rule = ((welcomeRulesRaw ?? []) as Rule[]).find(r => !allowedRuleIds || allowedRuleIds.includes(r.id)) ?? null;
    if (rule) matchedKeyword = "[first_dm]";
  }

  const welcome = rule;
  if (!welcome || (existing && existing.rule_id !== welcome.id)) return;

  // Cria event primeiro pra ter event_id
  const { data: eventRow } = existing ? { data: existing } : await sb
    .from("events")
    .insert({
      account_id: account.id,
      rule_id: welcome.id,
      ig_comment_id: messageMid,
      ig_media_id: storyMeta.storyId ?? null,
      ig_user_id: senderId,
      ig_username: null,
      comment_text: messageText,
      matched_keyword: matchedKeyword,
      public_reply_sent: false,
      dm_sent: false,
      raw_payload: msg,
    })
    .select("id")
    .single();

  if (!eventRow?.id) return;
  const eventId = eventRow.id;

  const originalButtons = collectButtons(welcome);
  const trackedButtons =
    originalButtons.length > 0
      ? await buildTrackedButtons({
          buttons: originalButtons,
          accountId: account.id,
          ruleId: welcome.id,
          eventId,
          igUserId: senderId,
          baseUrl,
        })
      : [];

  // Fetch sender username best-effort via Graph (optional; safe to fail)
  let senderUsername: string | null = null;
  try {
    const ures = await fetch(
      `https://graph.instagram.com/v25.0/${senderId}?fields=username`,
      { headers: { Authorization: `Bearer ${account.ig_access_token}` }, signal: AbortSignal.timeout(8_000) }
    );
    if (ures.ok) senderUsername = (await ures.json())?.username ?? null;
  } catch {}

  const personalizedMsg = interpolate(welcome.dm_message, {
    username: senderUsername,
  });

  const dm = await sendDirectMessage({
    context: { accountId: account.id, ruleId: welcome.id, eventId, sourceId: messageMid },
    recipientId: senderId,
    message: personalizedMsg,
    buttons: trackedButtons.length > 0 ? trackedButtons : null,
    accessToken: account.ig_access_token,
  });
  const dmSent = dm.ok;
  const dmError = dm.ok ? null : dm.error;




  maybeFireWebhook(account, "event.created", {
    event_id: eventId,
    rule_id: welcome.id,
    rule_name: welcome.name,
    trigger_type: welcome.trigger_type,
    ig_user_id: senderId,
    ig_username: senderUsername,
    message_text: messageText,
    matched_keyword: matchedKeyword,
    dm_sent: dmSent,
  });
}
