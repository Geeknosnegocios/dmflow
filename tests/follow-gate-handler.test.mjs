import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function fixture(profile, {session=true,sendResult={ok:true,data:{message_id:'m'}},text='PRONTO',user='person'}={}){
 const writes=[],sends=[];let lookups=0;
 const account={id:'owned',ig_username:'andrey.geek',ig_access_token:'fixture-token'};
 const flow={id:'session',account_id:'owned',rule_id:'rule',ig_user_id:'person',state:'waiting',ig_username:'tester'};
 const rule={id:'rule',dm_message:'APPROVED MATERIAL',continuation_keyword:'PRONTO',dm_buttons:[{url:'https://fixture.test',title:'Material'}]};
 const db={from(table){let values,filters=[];return {
  select(){return this},eq(k,v){filters.push([k,v]);return this},in(){return this},gt(){return this},order(){return this},limit(){return this},
  insert(v){values=v;writes.push([table,v]);return this},update(v){values=v;writes.push([table,v]);return this},
  async maybeSingle(){return {data:table==='instagram_flow_sessions'?(session&&filters.every(([k,v])=>k!=='ig_user_id'||v===flow.ig_user_id)?flow:null):rule}},
  async single(){return {data:{...values,id:'event',dm_sent:false}}},then(resolve){resolve({error:null})},
 }}};
 const module={exports:{}};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(new URL('../lib/follow-gate.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{
  module,exports:module.exports,AbortSignal,Date,encodeURIComponent,
  require:id=>id==='./meta'?{sendDirectMessage:async(v)=>{sends.push(v);return sendResult}}:id==='./tracking'?{buildTrackedButtons:async(v)=>v.buttons}:{interpolate:v=>v},
  fetch:async()=>{lookups++;if(profile instanceof Error)throw profile;return Response.json(profile?.body??profile??{}, {status:profile?.status??200})},
 });
 return {api:module.exports,run:()=>module.exports.processFollowGateMessage(db,account,{sender:{id:user},message:{mid:'inbound',text}},'https://fixture.test',['rule'],null),sends,writes,lookups:()=>lookups};
}
test('a real follower gets material only after PRONTO, through one flow-scoped action',async()=>{
 const f=fixture({is_user_follow_business:true});assert.equal(await f.run(),true);assert.equal(f.sends.length,1);assert.equal(f.sends[0].message,'APPROVED MATERIAL');assert.equal(f.sends[0].context.sourceId,'session');assert.equal(f.sends[0].buttons.length,1);assert.ok(f.writes.some(([t,v])=>t==='instagram_flow_sessions'&&v.state==='delivered'));
});
test('false, missing field and provider errors never release the material or link',async()=>{
 for(const profile of [{is_user_follow_business:false},{},{status:403,body:{error:{message:'fixture-token'}}},new Error('fixture-token')]){
  const f=fixture(profile);await f.run();assert.equal(f.sends.length,1);assert.notEqual(f.sends[0].message,'APPROVED MATERIAL');assert.equal(f.sends[0].buttons.length,0);assert.equal(f.sends[0].message.includes('fixture-token'),false);assert.ok(f.writes.some(([t,v])=>t==='instagram_flow_sessions'&&v.state==='waiting'));
 }
});
test('no consented session, another sender and unrelated text perform no profile lookup or send',async()=>{
 for(const options of [{session:false},{user:'another-person'},{text:'hello'}]){const f=fixture({is_user_follow_business:true},options);await f.run();assert.equal(f.lookups(),0);assert.equal(f.sends.length,0)}
});
test('an uncertain final message freezes the session for review instead of inviting a repeated send',async()=>{
 const f=fixture({is_user_follow_business:true},{sendResult:{ok:false,outcome:'uncertain',error:'unknown'}});await f.run();assert.ok(f.writes.some(([t,v])=>t==='instagram_flow_sessions'&&v.state==='needs_review'));
});
