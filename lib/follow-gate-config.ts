export function validFollowGate(value:Record<string,unknown>) {
 if(value.follow_gate!==undefined&&typeof value.follow_gate!=='boolean')return false;
 if(value.continuation_keyword!==undefined&&(typeof value.continuation_keyword!=='string'||!/^[A-Z0-9_]{2,24}$/.test(value.continuation_keyword)))return false;
 if(!value.follow_gate)return true;
 return typeof value.post_id==='string'&&/^\d{1,32}$/.test(value.post_id)&&value.trigger_type==='comment'&&
   typeof value.follow_prompt==='string'&&value.follow_prompt.trim().length>0&&new TextEncoder().encode(value.follow_prompt).length<=1000;
}
