import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {pickRule} from '../lib/match.ts';

function fixture({duplicateInbound=false}={}){
 const state={private:[],order:[]};const forbidden=()=>{throw Error('unexpected external work')};
 const rule={id:'rule',account_id:'account',active:true,platform:'instagram',trigger_type:'comment',match_mode:'exact',keyword:'TEST',post_id:'post',priority:10,test_mode:true,follow_gate:true,follow_prompt:'TEST opening: respond PRONTO',dm_message:'APPROVED MATERIAL',dm_buttons:[{url:'https://fixture.test',title:'Material'}]};
 const sb={rpc:async(name)=>{state.order.push(name);return {data:name==='record_instagram_inbound'?(duplicateInbound?[]:[{is_first_dm:true}]):true}},from(table){let insert=false;return {
  select(){return this},eq(){return this},order(){return this},limit(){return this},insert(){insert=true;return this},
  async maybeSingle(){return {data:null}},async single(){return {data:{id:'event'}}},then(resolve){resolve({data:table==='rules'?[rule]:[],error:null})},
 }}};
 const stubs={
  './follow-gate':{reserveFollowGate:async()=>{state.order.push('reserve');return 'session'},processFollowGateMessage:async()=>{state.order.push('continuation');return true}},
  '@/lib/comment-rules':{isOwnInstagramComment:()=>false,permitsTestComment:()=>true,publicReplyFor:()=>null},
  '@/lib/match':{pickRule},'@/lib/meta':{sendPrivateReply:async(v)=>{state.private.push(v);return {ok:true,data:{recipient_id:'canonical',message_id:'mid'}}},sendDirectMessage:forbidden,replyToComment:forbidden},
  '@/lib/tracking':{buildTrackedButtons:forbidden},'@/lib/placeholders':{interpolate:v=>v},'@/lib/outgoing-webhook':{dispatchOutgoing:forbidden},'@/lib/sentiment':{checkSentimentFilter:forbidden},'@/lib/variant-picker':{pickVariant:r=>({message:r.dm_message,buttons:r.dm_buttons,variant_index:null})},
 };
 const module={exports:{}};vm.runInNewContext(ts.transpileModule(fs.readFileSync(new URL('../lib/instagram-handlers.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{module,exports:module.exports,Date,process:{env:{}},fetch:forbidden,require:id=>{assert.ok(id in stubs,id);return stubs[id]}});
 return {api:module.exports,state,sb,account:{id:'account',ig_business_id:'business',ig_username:'andrey.geek',ig_access_token:'fixture-token'}};
}
test('comment handler sends only the opening prompt, binds canonical recipient and never looks up follower profile',async()=>{
 const f=fixture();await f.api.handleComment(f.sb,f.account,{id:'comment',text:'TEST',from:{id:'person',username:'tester'},media:{id:'post'}},'https://fixture.test',['rule'],true);
 assert.equal(f.state.private.length,1);assert.equal(f.state.private[0].message,'TEST opening: respond PRONTO');assert.equal(f.state.private[0].buttons,null);assert.ok(f.state.order.includes('complete_follow_gate_opening'));
});
test('message continuation runs only after accepting a real inbound MID; duplicates cannot advance it',async()=>{
 for(const duplicateInbound of [false,true]){const f=fixture({duplicateInbound});await f.api.handleMessage(f.sb,f.account,{timestamp:Date.now()-1000,sender:{id:'person'},recipient:{id:'business'},message:{mid:'inbound',text:'PRONTO'}},'https://fixture.test',['rule'],true);
  assert.equal(f.state.order[0],'record_instagram_inbound');assert.equal(f.state.order.includes('continuation'),!duplicateInbound);
 }
});
