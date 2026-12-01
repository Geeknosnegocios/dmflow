import { sendDirectMessage } from './meta';
import { buildTrackedButtons } from './tracking';
import { interpolate } from './placeholders';
import type { Account,Rule } from '@/types/db';

export async function reserveFollowGate(sb:any,account:Account,rule:Rule,eventId:string,userId:string|undefined,username:string|undefined) {
 const result=await sb.rpc('reserve_follow_gate',{p_account_id:account.id,p_rule_id:rule.id,p_event_id:eventId,p_user_id:userId??null,p_username:username??null});
 if(result.error)throw new Error('follow_gate_reservation_failed');
 return typeof result.data==='string'?result.data:null;
}

export async function followingStatus(account:Account,userId:string):Promise<'following'|'not_following'|'unknown'> {
 try {
  const res=await fetch(`https://graph.instagram.com/v25.0/${encodeURIComponent(userId)}?fields=is_user_follow_business`,{
   headers:{Authorization:`Bearer ${account.ig_access_token}`},cache:'no-store',signal:AbortSignal.timeout(8_000),
  });
  if(!res.ok)return 'unknown';
  const value=(await res.json())?.is_user_follow_business;
  return value===true?'following':value===false?'not_following':'unknown';
 }catch{return 'unknown';}
}

/** Called only AFTER record_instagram_inbound accepted/recognized the signed MID. */
export async function processFollowGateMessage(sb:any,account:Account,msg:any,baseUrl:string,allowedRuleIds:string[]|undefined,existing:any):Promise<boolean> {
 const found=await sb.from('instagram_flow_sessions').select('*').eq('account_id',account.id).eq('ig_user_id',msg.sender.id)
   .eq('state','waiting').gt('expires_at',new Date().toISOString()).order('created_at',{ascending:false}).limit(1).maybeSingle();
 if(found.error)throw new Error('follow_gate_lookup_failed');
 const session=found.data;
 if(!session){
  if(existing?.flow_session_id && existing.dm_state==='not_started') {
    const saved=await sb.from('events').update({dm_state:'suppressed',dm_error:'follow_gate_closed'}).eq('id',existing.id).eq('account_id',account.id);
    if(saved.error)throw new Error('follow_gate_closed_outcome_failed');
    return true;
  }
  return false;
 }
 const lookup=await sb.from('rules').select('*').eq('id',session.rule_id).eq('account_id',account.id).eq('active',true).eq('follow_gate',true).maybeSingle();
 if(lookup.error)throw new Error('follow_gate_rule_failed');
 const rule=lookup.data as Rule|null;
 if(!rule || (allowedRuleIds&&!allowedRuleIds.includes(rule.id)))return true;
 const keyword=rule.continuation_keyword?.trim().toUpperCase()||'PRONTO';
 if(typeof msg.message?.text!=='string'||msg.message.text.trim().toUpperCase()!==keyword)return true;
 if(existing && existing.rule_id!==rule.id)return true;
 const inserted=existing?{data:existing}:await sb.from('events').insert({
  account_id:account.id,rule_id:rule.id,ig_comment_id:msg.message.mid,ig_user_id:msg.sender.id,
  flow_session_id:session.id,ig_username:session.ig_username,comment_text:msg.message.text,matched_keyword:'[follow_gate_ready]',dm_sent:false,public_reply_sent:false,raw_payload:msg,
 }).select('*').single();
 if(!inserted.data?.id)return true;
 const event=inserted.data;
 if(event.dm_sent){
  if(session.pending_inbound_mid===msg.message.mid && session.last_check==='following') {
   const saved=await sb.from('instagram_flow_sessions').update({state:'delivered'}).eq('id',session.id).eq('account_id',account.id);
   if(saved.error)throw new Error('follow_gate_outcome_failed');
  }
  return true;
 }
 const status=await followingStatus(account,msg.sender.id);
 const intent=await sb.from('instagram_flow_sessions').update({last_check:status,pending_inbound_mid:msg.message.mid}).eq('id',session.id).eq('account_id',account.id);
 if(intent.error)throw new Error('follow_gate_intent_failed');
 const message=status==='following'?interpolate(rule.dm_message,{username:session.ig_username}):status==='not_following'
  ?`Ainda não confirmei que você segue @${account.ig_username}. Siga a conta e responda ${keyword} novamente.`
  :`Não consegui confirmar o acompanhamento agora. Tente responder ${keyword} mais tarde.`;
 const buttons=status==='following'?(rule.dm_buttons?.length?rule.dm_buttons:rule.dm_button_url&&rule.dm_button_text?[{url:rule.dm_button_url,title:rule.dm_button_text}]:[]):[];
 const tracked=buttons.length?await buildTrackedButtons({buttons,accountId:account.id,ruleId:rule.id,eventId:event.id,igUserId:msg.sender.id,baseUrl}):[];
 const dm=await sendDirectMessage({context:{accountId:account.id,ruleId:rule.id,eventId:event.id,sourceId:status==='following'?session.id:msg.message.mid},recipientId:msg.sender.id,message,buttons:tracked,accessToken:account.ig_access_token});
 const review=!dm.ok&&(dm.outcome==='uncertain'||(dm.outcome==='rejected'&&![4,17,32,613,80004].includes(dm.code??-1)));
 const state=review?'needs_review':dm.ok&&status==='following'?'delivered':'waiting';
 const saved=await sb.from('instagram_flow_sessions').update({state}).eq('id',session.id).eq('account_id',account.id).eq('pending_inbound_mid',msg.message.mid).in('state',['waiting','delivering']);
 if(saved.error)throw new Error('follow_gate_outcome_failed');
 if(dm.ok&&status==='following'&&rule.followup_delay_hours&&rule.followup_delay_hours>0&&rule.followup_delay_hours<24&&rule.followup_message){
  const scheduled=await sb.from('followups').insert({event_id:event.id,rule_id:rule.id,account_id:account.id,ig_user_id:msg.sender.id,scheduled_for:new Date(Date.now()+rule.followup_delay_hours*3600000).toISOString(),automation_version:1});
  if(scheduled.error)throw new Error('follow_gate_followup_failed');
 }
 return true;
}
