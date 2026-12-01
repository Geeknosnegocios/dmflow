/** No retry here: a claimed action is consumed even when the HTTP result is lost. */
export type AutomationContext = {
  accountId: string;
  ruleId: string;
  eventId: string;
  sourceId: string;
  followupId?: string;
};
export type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; outcome?: 'rejected' | 'uncertain' | 'suppressed'; code?: number };

export async function runClaimedAction<T>(db: any, context: AutomationContext,
  kind: 'private_reply' | 'public_reply' | 'direct_message' | 'followup', target: string,
  send: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  if (!context?.accountId || !context.ruleId || !context.eventId || !context.sourceId) {
    return { ok: false, error: 'automation_context_required', outcome: 'suppressed' };
  }
  let claim: any;
  try {
    const result = await db.rpc('claim_automation_action', {
      p_account_id: context.accountId, p_rule_id: context.ruleId, p_event_id: context.eventId,
      p_kind: kind, p_source_id: context.sourceId, p_target: target,
    });
    if (result.error) throw new Error('claim_failed');
    claim = result.data;
  } catch {
    return { ok: false, error: 'automation_claim_failed', outcome: 'suppressed' };
  }
  if (typeof claim !== 'string') return { ok: false, error: 'automation_not_eligible_or_claimed', outcome: 'suppressed' };
  let result: ActionResult<T>;
  try { result = await send(); }
  catch { result = { ok: false, error: 'provider_result_unknown', outcome: 'uncertain' }; }
  const state = result.ok ? 'accepted' : result.outcome === 'rejected' ? 'rejected' : 'uncertain';
  try {
    const saved = await db.rpc('finish_automation_action', {
      p_action_id: claim, p_state: state,
      p_message_id: result.ok ? (result.data as any)?.message_id ?? (result.data as any)?.id ?? null : null,
      p_error_code: result.ok ? null : result.code ?? null,
    });
    if (saved.error || saved.data !== true) throw new Error('finish_failed');
  } catch {
    return { ok: false, error: 'automation_outcome_not_persisted', outcome: 'uncertain' };
  }
  return result;
}
