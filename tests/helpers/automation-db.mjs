import assert from 'node:assert/strict';
import fs from 'node:fs';
const {PGlite}=await import(process.env.DMFLOW_PGLITE_MODULE || '@electric-sql/pglite');
const account='00000000-0000-0000-0000-000000000001', rule='00000000-0000-0000-0000-000000000002', event='00000000-0000-0000-0000-000000000003';
const fixture=`
create role anon; create role authenticated; create role service_role bypassrls;
create schema dmflow;
create table dmflow.accounts(id uuid primary key, active boolean, ig_username text);
create table dmflow.rules(id uuid primary key, account_id uuid, active boolean, triggered_count int default 0,created_at timestamptz default now(),post_id text default 'post');
create table dmflow.events(id uuid primary key,account_id uuid,rule_id uuid,ig_comment_id text unique,ig_user_id text,ig_media_id text default 'post',created_at timestamptz default now(),dm_sent boolean default false,dm_error text,public_reply_sent boolean default false,public_reply_error text);
create table dmflow.dm_senders(account_id uuid,ig_user_id text,first_seen_at timestamptz default now(),message_count int default 1,primary key(account_id,ig_user_id));
create table dmflow.followups(id uuid primary key,event_id uuid,account_id uuid,rule_id uuid,ig_user_id text,scheduled_for timestamptz,sent_at timestamptz,skipped_reason text);
insert into dmflow.accounts values('${account}',true,'andrey.geek');
insert into dmflow.rules(id,account_id,active,triggered_count) values('${rule}','${account}',true,0);
insert into dmflow.events(id,account_id,rule_id,ig_comment_id,ig_user_id) values('${event}','${account}','${rule}','comment','person');`;
export async function createAutomationDb(phase=1){const d=new PGlite();await d.exec(fixture);const paths=fs.readdirSync(new URL('../../supabase/migrations/',import.meta.url)).filter(n=>!n.endsWith('_phase2_worker_scheduler.sql')&&new RegExp(`_phase[1-${phase}]_`).test(n)).sort();assert.ok(paths.length);for(const path of paths)await d.exec(fs.readFileSync(new URL(`../../supabase/migrations/${path}`,import.meta.url),'utf8'));return d;}