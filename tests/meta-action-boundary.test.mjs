import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as safety from '../lib/automation-safety.ts';
const context={accountId:'account',ruleId:'rule',eventId:'event',sourceId:'comment'};
function fixture({claim='claim',finish=true,response,throws=false}={}){
 const state={calls:[],writes:[]};let reserved=false;
 const db={rpc:async(name,args)=>{state.writes.push({name,args});if(name==='claim_automation_action'){if(reserved)return {data:null};reserved=true;return {data:claim}}return {data:finish}}};
 const module={exports:{}};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(new URL('../lib/meta.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{
  module,exports:module.exports,AbortSignal,Response,
  require:id=>id==='./supabase'?{supabaseAdmin:()=>db}:id==='./automation-safety'?safety:(()=>{throw Error(id)})(),
  fetch:async(url,init)=>{state.calls.push({url,init});if(throws)throw Error('fixture-token');return response??Response.json({recipient_id:'person',message_id:'mid'})},
 });return {api:module.exports,state};
}
const send=(f,extra={})=>f.api.sendPrivateReply({context,commentId:'comment',message:'test',accessToken:'fixture-token',...extra});
test('an unclaimed action or missing context cannot reach Graph',async()=>{
 for(const claim of [null,[]]){const f=fixture({claim});const r=await send(f);assert.equal(r.ok,false);assert.equal(f.state.calls.length,0)}
 const f=fixture();assert.equal((await send(f,{context:undefined})).ok,false);assert.equal(f.state.calls.length,0);
});
test('two attempts sharing one reservation make only one provider call',async()=>{
 const f=fixture();const r=await Promise.all([send(f),send(f)]);assert.equal(r.filter(x=>x.ok).length,1);assert.equal(f.state.calls.length,1);assert.equal(f.state.writes.at(-1).args.p_message_id,'mid');
});
test('HTTP refusal has a safe structured code; 5xx, lost response and malformed success are uncertain',async()=>{
 for(const options of [
  {response:Response.json({error:{code:10,message:'fixture-token'}},{status:400})},
  {response:Response.json({error:{code:2,message:'fixture-token'}},{status:500})},
  {throws:true},{response:Response.json({})},
 ]){
  const f=fixture(options);const r=await send(f);assert.equal(r.ok,false);assert.equal(JSON.stringify(r).includes('fixture-token'),false);
  assert.equal(f.state.writes.at(-1).args.p_state,options.response?.status===400?'rejected':'uncertain');assert.equal(f.state.calls.length,1);
 }
});
test('provider success followed by database failure is never reported as confirmed',async()=>{
 const f=fixture({finish:false});const r=await send(f);assert.equal(r.ok,false);assert.equal(r.outcome,'uncertain');assert.equal(f.state.calls.length,1);
});
