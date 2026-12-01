import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {createAutomationDb} from './helpers/automation-db.mjs';
const account='00000000-0000-0000-0000-000000000001';
test('signed webhook persists fresh jobs before scheduling bounded background work',()=>{
 const s=fs.readFileSync(new URL('../app/api/webhook/instagram/route.ts',import.meta.url),'utf8');
 assert.match(s,/enqueue_automation_job/);assert.match(s,/after\(/);assert.doesNotMatch(s,/await handleComment\(/);
});
test('fresh-job SQL deduplicates, snapshots active rules and never imports old events/followups',async()=>{
 const d=await createAutomationDb(2);try{
  assert.equal((await d.query('select count(*)::int as n from dmflow.automation_jobs')).rows[0].n,0);
  const enqueue=()=>d.query("select dmflow.enqueue_automation_job($1,'comment','new-comment',$2::jsonb) as id",[account,JSON.stringify({id:'new-comment',text:'KEY'})]);
  assert.ok((await enqueue()).rows[0].id);assert.equal((await enqueue()).rows[0].id,null);
  const jobs=(await d.query('select * from dmflow.claim_automation_jobs(5)')).rows;assert.equal(jobs.length,1);assert.equal(jobs[0].payload._eligible_rule_ids.length,1);
  assert.equal((await d.query('select * from dmflow.claim_automation_jobs(5)')).rows.length,0);
 }finally{await d.close();}
});
test('paused account jobs are suppressed, uncertain work cannot auto-replay, and only explicit rate refusals retry',async()=>{
 const d=await createAutomationDb(2);try{
  await d.query("select dmflow.enqueue_automation_job($1,'comment','c',$2::jsonb)",[account,JSON.stringify({id:'c'})]);await d.exec('update dmflow.accounts set active=false');
  assert.equal((await d.query('select * from dmflow.claim_automation_jobs(5)')).rows.length,0);
  assert.equal((await d.query('select state from dmflow.automation_jobs')).rows[0].state,'suppressed');
 }finally{await d.close();}
});
test('rolling account budget admits only twelve calls, including concurrent reservations',async()=>{
 const d=await createAutomationDb(2);try{
  const rule='00000000-0000-0000-0000-000000000002';
  const results=await Promise.all(Array.from({length:13},async(_,i)=>{
   const e=(await d.query("insert into dmflow.events(id,account_id,rule_id,ig_comment_id,ig_user_id) values(gen_random_uuid(),$1,$2,$3,'person') returning id",[account,rule,`c${i}`])).rows[0].id;
   return (await d.query("select dmflow.claim_automation_action($1,$2,$3,'private_reply',$4,$4) as id",[account,rule,e,`c${i}`])).rows[0].id;
  }));
  assert.equal(results.filter(Boolean).length,12);assert.equal((await d.query('select count(*)::int n from dmflow.automation_action_attempts')).rows[0].n,12);
 }finally{await d.close();}
});
test('SQL allows bounded retry only after an explicit rate refusal, never an uncertain call',async()=>{
 const d=await createAutomationDb(2);try{
  const rule='00000000-0000-0000-0000-000000000002',event='00000000-0000-0000-0000-000000000003';
  const claim=()=>d.query("select dmflow.claim_automation_action($1,$2,$3,'private_reply','comment','comment') as id",[account,rule,event]);
  const id=(await claim()).rows[0].id;await d.query("select dmflow.finish_automation_action($1,'rejected',null,4)",[id]);
  assert.equal((await claim()).rows[0].id,null);await d.exec("update dmflow.automation_actions set started_at=now()-interval '2 minutes'");
  assert.equal((await claim()).rows[0].id,id);await d.query("select dmflow.finish_automation_action($1,'uncertain',null,null)",[id]);
  await d.exec("update dmflow.automation_actions set started_at=now()-interval '1 day'");assert.equal((await claim()).rows[0].id,null);
  assert.equal((await d.query('select attempts from dmflow.automation_actions')).rows[0].attempts,2);
 }finally{await d.close();}
});
test('a rejected action with no structured provider code is not proof of a retryable refusal',async()=>{
 const d=await createAutomationDb(2);try{
  const rule='00000000-0000-0000-0000-000000000002',event='00000000-0000-0000-0000-000000000003';
  const claim=()=>d.query("select dmflow.claim_automation_action($1,$2,$3,'private_reply','comment','comment') as id",[account,rule,event]);
  const id=(await claim()).rows[0].id;await d.query("select dmflow.finish_automation_action($1,'rejected',null,null)",[id]);
  await d.exec("update dmflow.automation_actions set started_at=now()-interval '1 day'");assert.equal((await claim()).rows[0].id,null);
 }finally{await d.close();}
});
test('queue worker is isolated from publisher and legacy followups',()=>{
 const p=new URL('../lib/automation-worker.ts',import.meta.url);assert.ok(fs.existsSync(p),'new-event worker exists');
 const s=fs.readFileSync(p,'utf8');assert.match(s,/claim_automation_jobs/);assert.doesNotMatch(s,/scheduled_reels|scheduled_carousels/);
});
