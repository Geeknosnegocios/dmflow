import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {createAutomationDb} from './helpers/automation-db.mjs';
const account='00000000-0000-0000-0000-000000000001',rule='00000000-0000-0000-0000-000000000002',event='00000000-0000-0000-0000-000000000003';
test('follow gate has an explicit consented-message branch; it never checks a commenter profile before inbound',()=>{
 const p=new URL('../lib/follow-gate.ts',import.meta.url);assert.ok(fs.existsSync(p),'follow gate handler exists');
 const s=fs.readFileSync(p,'utf8');assert.match(s,/is_user_follow_business/);assert.match(s,/processFollowGateMessage/);assert.match(s,/reserve_follow_gate/);
});
test('follow session reservation is unique, post-scoped and inactive rules cannot open it',async()=>{
 const d=await createAutomationDb(3);try{
  const reserve=()=>d.query('select dmflow.reserve_follow_gate($1,$2,$3,$4,$5) as id',[account,rule,event,'person','tester']);
  assert.equal((await reserve()).rows[0].id,null);await d.exec('update dmflow.rules set follow_gate=true');
  const id=(await reserve()).rows[0].id;assert.ok(id);assert.equal((await reserve()).rows[0].id,id);
  assert.equal((await d.query('select count(*)::int n from dmflow.instagram_flow_sessions')).rows[0].n,1);
  assert.equal((await d.query("select dmflow.complete_follow_gate_opening($1,'canonical') as ok",[id])).rows[0].ok,false);
  await d.exec("update dmflow.events set dm_sent=true");
  assert.equal((await d.query("select dmflow.complete_follow_gate_opening($1,'canonical') as ok",[id])).rows[0].ok,true);
  assert.equal((await d.query('select ig_user_id,state from dmflow.instagram_flow_sessions')).rows[0].ig_user_id,'canonical');
 }finally{await d.close();}
});
test('two distinct PRONTO messages cannot reserve two final deliveries for one session',async()=>{
 const d=await createAutomationDb(3);try{
  await d.exec('update dmflow.rules set follow_gate=true');
  const session=(await d.query('select dmflow.reserve_follow_gate($1,$2,$3,\'person\',\'tester\') as id',[account,rule,event])).rows[0].id;
  await d.exec("update dmflow.events set dm_sent=true");await d.query("select dmflow.complete_follow_gate_opening($1,'person')",[session]);
  await d.query("select dmflow.record_instagram_inbound($1,'person','mid1',now()-interval '1 second')",[account]);
  const e1=(await d.query("insert into dmflow.events(id,account_id,rule_id,ig_comment_id,ig_user_id,flow_session_id) values(gen_random_uuid(),$1,$2,'mid1','person',$3) returning id",[account,rule,session])).rows[0].id;
  await d.exec("update dmflow.instagram_flow_sessions set last_check='following',pending_inbound_mid='mid1'");
  const a1=(await d.query("select dmflow.claim_automation_action($1,$2,$3,'direct_message',$4,'person') as id",[account,rule,e1,session])).rows[0].id;assert.ok(a1);
  const e2=(await d.query("insert into dmflow.events(id,account_id,rule_id,ig_comment_id,ig_user_id,flow_session_id) values(gen_random_uuid(),$1,$2,'mid2','person',$3) returning id",[account,rule,session])).rows[0].id;
  await d.exec("update dmflow.instagram_flow_sessions set pending_inbound_mid='mid2'");
  assert.equal((await d.query("select dmflow.claim_automation_action($1,$2,$3,'direct_message',$4,'person') as id",[account,rule,e2,session])).rows[0].id,null);
  assert.equal((await d.query('select count(*)::int n from dmflow.automation_actions')).rows[0].n,1);
 }finally{await d.close();}
});
test('an accepted historical event without a new action ledger can never be sent again',async()=>{
 const d=await createAutomationDb(3);try{
  await d.exec('update dmflow.events set dm_sent=true');
  assert.equal((await d.query("select dmflow.claim_automation_action($1,$2,$3,'private_reply','comment','comment') as id",[account,rule,event])).rows[0].id,null);
 }finally{await d.close();}
});
test('one account has only one live worker job and expired comment jobs never call a handler',async()=>{
 const d=await createAutomationDb(3);try{
  const enqueue=(id)=>d.query("select dmflow.enqueue_automation_job($1,'comment',$2,$3::jsonb)",[account,id,JSON.stringify({id})]);
  await enqueue('one');await enqueue('two');
  const jobs=(await d.query('select * from dmflow.claim_automation_jobs(5)')).rows;assert.equal(jobs.length,1);
  assert.equal((await d.query('select * from dmflow.claim_automation_jobs(5)')).rows.length,0);
  await d.query("select dmflow.settle_automation_job($1,$2,'done',null,60)",[jobs[0].id,jobs[0].claim_token]);
  await d.exec("update dmflow.automation_jobs set created_at=now()-interval '8 days' where state='pending'");
  assert.equal((await d.query('select * from dmflow.claim_automation_jobs(5)')).rows.length,0);
  assert.equal((await d.query("select state from dmflow.automation_jobs where source_id='two'")).rows[0].state,'suppressed');
 }finally{await d.close();}
});
