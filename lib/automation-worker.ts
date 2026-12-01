import { handleComment, handleMessage } from './instagram-handlers';

const RATE_CODES = new Set([4,17,32,613,80004]);
/** Only jobs inserted by the signed receiver are read. Never imports historical queues. */
export async function drainAutomationJobs(sb: any) {
  const { data: jobs, error } = await sb.rpc('claim_automation_jobs', {p_limit:2});
  if (error) throw new Error('automation_queue_lookup_failed');
  const results: Array<{id:string;state:string}> = [];
  const deadline = Date.now()+30_000;
  for (const job of jobs ?? []) {
    let state='done', reason:string|null=null, delay=60;
    try {
      if (Date.now()>deadline) { state='pending'; reason='invocation_budget'; }
      else {
        const found = await sb.from('accounts').select('*').eq('id',job.account_id).eq('active',true).maybeSingle();
        if (found.error) throw new Error('account_lookup');
        if (!found.data || found.data.ig_username==='andreyogeek') {state='suppressed';reason='account_disabled';}
        else {
          const ids = Array.isArray(job.payload._eligible_rule_ids) ? job.payload._eligible_rule_ids : [];
          const handler = job.kind==='comment' ? handleComment : handleMessage;
          await handler(sb,found.data,job.payload,'https://dmflow.vercel.app',ids,true);
          const event = await sb.from('events').select('id,rule_id,dm_sent,dm_state,public_reply_state')
            .eq('account_id',job.account_id).eq('ig_comment_id',job.source_id).maybeSingle();
          if (event.error) throw new Error('event_lookup');
          const actions = await sb.from('automation_actions').select('state,error_code,attempts,started_at')
            .eq('account_id',job.account_id).eq('event_id',event.data?.id??'00000000-0000-0000-0000-000000000000');
          if (actions.error) throw new Error('outcome_lookup');
          const unresolved = (actions.data??[]).find((a:any)=>a.state==='started'||a.state==='uncertain');
          const retry = (actions.data??[]).find((a:any)=>a.state==='rejected'&&RATE_CODES.has(a.error_code)&&a.attempts<4);
          if (unresolved) {state='needs_review';reason='provider_result_unknown';}
          else if (retry) {
            state='pending';reason='explicit_rate_refusal';
            delay=Math.max(5,Math.ceil((Date.parse(retry.started_at)+(retry.attempts===1?60:retry.attempts===2?300:1200)*1000-Date.now())/1000));
          } else if (event.data?.rule_id) {
            const rule=await sb.from('rules').select('active,public_reply,public_reply_variants').eq('id',event.data.rule_id).eq('account_id',job.account_id).maybeSingle();
            if(rule.error)throw new Error('rule_lookup');
            if(!rule.data?.active){state='suppressed';reason='rule_disabled';}
            else if (event.data.dm_state==='not_started' || (job.kind==='comment' && event.data.dm_sent && event.data.public_reply_state==='not_started' && (rule.data.public_reply || rule.data.public_reply_variants?.length))) {
              state='pending';reason='send_budget';
            }
          }
        }
      }
    } catch { state='needs_review';reason='processing_interrupted'; }
    const saved=await sb.rpc('settle_automation_job',{p_job_id:job.id,p_claim:job.claim_token,p_state:state,p_reason:reason,p_delay_seconds:delay});
    if(saved.error||saved.data!==true)throw new Error('automation_queue_outcome_failed');
    results.push({id:job.id,state});
  }
  return results;
}
