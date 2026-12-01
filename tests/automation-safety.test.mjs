import assert from 'node:assert/strict';
import test from 'node:test';
import { runClaimedAction } from '../lib/automation-safety.ts';
const context = {accountId:'account',ruleId:'rule',eventId:'event',sourceId:'comment'};

test('only a successful unique database claim can call the provider', async () => {
  for (const response of [{error:{}}, {data:null}, {data:[]}]) {
    let calls=0;
    const r=await runClaimedAction({rpc:async()=>response},context,'private_reply','comment',async()=>{calls++;return {ok:true,data:{message_id:'m'}}});
    assert.equal(r.ok,false);assert.equal(calls,0);
  }
});
test('a crash or transport error after claim is uncertain and has no automatic retry',async()=>{
  let calls=0;const writes=[];
  const db={rpc:async(name,args)=>{writes.push({name,args});return {data:name==='claim_automation_action'?'claim':true}}};
  const r=await runClaimedAction(db,context,'direct_message','recipient',async()=>{calls++;throw Error('fixture-secret')});
  assert.equal(r.outcome,'uncertain');assert.equal(calls,1);assert.equal(writes[1].args.p_state,'uncertain');assert.equal(JSON.stringify(r).includes('fixture-secret'),false);
});
test('accepted message ID is persisted and a failed write must not claim confirmed success',async()=>{
  for(const fail of [false,true]){
    const writes=[];const db={rpc:async(name,args)=>{writes.push({name,args});return name==='claim_automation_action'?{data:'claim'}:fail?{error:{}}:{data:true}}};
    const r=await runClaimedAction(db,context,'followup','recipient',async()=>({ok:true,data:{message_id:'message'}}));
    assert.equal(writes[1].args.p_message_id,'message');assert.equal(r.ok,!fail);if(fail)assert.equal(r.outcome,'uncertain');
  }
});
