import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
const {PGlite}=await import(process.env.DMFLOW_PGLITE_MODULE || '@electric-sql/pglite');
const account='00000000-0000-0000-0000-000000000001', rule='00000000-0000-0000-0000-000000000002', event='00000000-0000-0000-0000-000000000003';
const fixture=`
create role anon; create role authenticated; create role service_role bypassrls;
create schema dmflow;
create table dmflow.accounts(id uuid primary key, active boolean, ig_username text);
create table dmflow.rules(id uuid primary key, account_id uuid, active boolean, triggered_count int default 0);
create table dmflow.events(id uuid primary key,account_id uuid,rule_id uuid,ig_comment_id text unique,ig_user_id text,created_at timestamptz default now(),dm_sent boolean default false,dm_error text,public_reply_sent boolean default false,public_reply_error text);
create table dmflow.dm_senders(account_id uuid,ig_user_id text,first_seen_at timestamptz default now(),message_count int default 1,primary key(account_id,ig_user_id));
create table dmflow.followups(id uuid primary key,event_id uuid,account_id uuid,rule_id uuid,ig_user_id text,scheduled_for timestamptz,sent_at timestamptz,skipped_reason text);
insert into dmflow.accounts values('${account}',true,'andrey.geek');
insert into dmflow.rules values('${rule}','${account}',true,0);
insert into dmflow.events(id,account_id,rule_id,ig_comment_id,ig_user_id) values('${event}','${account}','${rule}','comment','person');`;
async function db(){const d=new PGlite();await d.exec(fixture);const path=fs.readdirSync(new URL('../supabase/migrations/',import.meta.url)).find(n=>n.endsWith('_phase1_automation_safety.sql'));assert.ok(path);await d.exec(fs.readFileSync(new URL(`../supabase/migrations/${path}`,import.meta.url),'utf8'));return d;}
const claim=(d,kind='private_reply',source='comment',target='comment')=>d.query('select dmflow.claim_automation_action($1,$2,$3,$4,$5,$6) as id',[account,rule,event,kind,source,target]);

test('SQL private-reply claim is consumed once, records message ID and never reopens after uncertain finish',async()=>{
 const d=await db();try{const a=(await claim(d)).rows[0].id;assert.ok(a);assert.equal((await claim(d)).rows[0].id,null);
 await d.query("select dmflow.finish_automation_action($1,'uncertain',null,null)",[a]);assert.equal((await claim(d)).rows[0].id,null);
 assert.equal((await d.query('select dm_state from dmflow.events')).rows[0].dm_state,'uncertain');
 }finally{await d.close();}
});
test('SQL inbound dedupe is monotonic, requires active account and an honest timestamp',async()=>{
 const d=await db();try{const inbound=(mid,ts)=>d.query('select * from dmflow.record_instagram_inbound($1,$2,$3,$4)',[account,'person',mid,ts]);
 const now=new Date();assert.equal((await inbound('m1',now)).rows[0].is_first_dm,true);assert.equal((await inbound('m1',now)).rows.length,0);
 assert.equal((await inbound('m2',new Date(now-60000))).rows[0].is_first_dm,false);
 assert.equal(new Date((await d.query('select last_inbound_at from dmflow.dm_senders')).rows[0].last_inbound_at).getTime(),now.getTime());
 assert.equal((await inbound('future',new Date(+now+60000))).rows.length,0);
 await d.exec('update dmflow.accounts set active=false');assert.equal((await inbound('paused',now)).rows.length,0);
 }finally{await d.close();}
});
test('SQL direct-message claims require last user inbound within 24h; URL clicks/legacy senders grant no window',async()=>{
 const d=await db();try{assert.equal((await claim(d,'direct_message','comment','person')).rows[0].id,null);
 await d.query('insert into dmflow.dm_senders(account_id,ig_user_id,last_inbound_at) values($1,$2,now()-interval \'25 hours\')',[account,'person']);
 assert.equal((await claim(d,'direct_message','comment','person')).rows[0].id,null);
 await d.exec("update dmflow.dm_senders set last_inbound_at=now()-interval '1 minute'");
 const id=(await claim(d,'direct_message','comment','person')).rows[0].id;assert.ok(id);
 await d.query("select dmflow.finish_automation_action($1,'accepted','message-id',null)",[id]);
 const e=(await d.query('select dm_sent,dm_state,dm_message_id from dmflow.events')).rows[0];assert.equal(e.dm_sent,true);assert.equal(e.dm_message_id,'message-id');
 }finally{await d.close();}
});
test('SQL refuses cross-account/wrong recipient/paused rules, and client roles cannot claim',async()=>{
 const d=await db();try{assert.equal((await claim(d,'private_reply','comment','wrong')).rows[0].id,null);
 await d.exec('update dmflow.rules set active=false');assert.equal((await claim(d)).rows[0].id,null);
 assert.equal((await d.query("select has_function_privilege('anon','dmflow.claim_automation_action(uuid,uuid,uuid,text,text,text)','execute') as allowed")).rows[0].allowed,false);
 assert.equal((await d.query("select has_table_privilege('authenticated','dmflow.automation_actions','select') as allowed")).rows[0].allowed,false);
 }finally{await d.close();}
});
